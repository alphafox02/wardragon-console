"""DragonSDR upgrades, run through the real helper script in a sandbox."""

import getpass
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from wardragon_console.settings import Settings
from wardragon_console.upgrade import TARGETS
from wardragon_console.updates import check_for_updates

ROOT = Path(__file__).resolve().parent.parent
HELPER = ROOT / "packaging" / "wardragon-upgrade"
LICENSED_CFG = '{"remote": "https://api.example.net", "license_key": "dk_secret"}\n'

RUNUSER = """#!/bin/bash
while [[ "$1" != "--" ]]; do shift; done
shift
case " $* " in
  *" fetch "*)
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$SANDBOX/upstream.insteadOf"
    export GIT_CONFIG_VALUE_0="https://github.com/alphafox02/dragonsdr_dji_droneid.git" ;;
esac
exec "$@"
"""

SYSTEMCTL = """#!/bin/bash
svc="${@: -1}"
case "$1" in
  is-active) grep -qx "$svc" "$SANDBOX/active" ;;
  show) echo "argv[]=/usr/bin/python3 $(cat "$SANDBOX/runs_from")/x.py" ;;
  restart) echo "$2" >> "$SANDBOX/restarted" ;;
esac
"""


class DragonSdrUpgradeTests(unittest.TestCase):
    def setUp(self):
        if not shutil.which("git"):
            self.skipTest("git not available")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.box = Path(tmp.name)
        self.upstream = self.box / "upstream"
        self.repo = self.box / "WarDragon" / "dragonsdr_dji_droneid"
        (self.box / "state").mkdir()
        (self.box / "WarDragon").mkdir()
        (self.box / "bin").mkdir()
        for name, body in {"runuser": RUNUSER, "systemctl": SYSTEMCTL, "install": "#!/bin/sh\n", "sleep": "#!/bin/sh\n"}.items():
            path = self.box / "bin" / name
            path.write_text(body)
            path.chmod(0o755)
        (self.box / "active").write_text("dji-receiver.service\ndragonscope.service\n")
        (self.box / "runs_from").write_text(str(self.repo))

        self._git(self.box, "init", "-q", "-b", "main", str(self.upstream))
        self._push({"dji_receiver.py": "v1\n", "dragonscope.cfg": '{"license_key": "CHANGE_ME"}\n', "dragonscope.service": "v1\n"})
        self._git(self.box, "clone", "-q", str(self.upstream), str(self.repo))
        self._git(self.repo, "remote", "set-url", "origin", "https://github.com/alphafox02/dragonsdr_dji_droneid.git")
        self.cfg = self.repo / "dragonscope.cfg"
        self.cfg.write_text(LICENSED_CFG)
        self.cfg.chmod(0o600)
        self.before = self._head(self.repo)

        script = HELPER.read_text()
        for old, new in {
            "OWNER=dragon\n": f"OWNER={getpass.getuser()}\n",
            "OWNER_HOME=/home/dragon\n": f"OWNER_HOME={self.box}\n",
            "REPO_ROOT=/home/dragon/WarDragon\n": f"REPO_ROOT={self.box}/WarDragon\n",
            "STATE_DIR=/var/lib/wardragon-upgrade\n": f"STATE_DIR={self.box}/state\n",
            "[[ $EUID -eq 0 ]]": "[[ 1 -eq 1 ]]",
        }.items():
            self.assertIn(old, script)
            script = script.replace(old, new)
        self.script = self.box / "wardragon-upgrade"
        self.script.write_text(script)

    def _git(self, cwd, *args):
        return subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
            cwd=cwd, check=True, capture_output=True, text=True,
        ).stdout.strip()

    def _push(self, files):
        for name, text in files.items():
            (self.upstream / name).write_text(text)
        self._git(self.upstream, "add", "-A")
        self._git(self.upstream, "commit", "-qm", "change")

    def _head(self, repo):
        return self._git(repo, "rev-parse", "HEAD")

    def _upgrade(self):
        env = {**os.environ, "PATH": f"{self.box}/bin:{os.environ['PATH']}", "SANDBOX": str(self.box)}
        subprocess.run(["bash", str(self.script), "run", "dragonsdr"], env=env, timeout=60, check=False)
        status = self.box / "state" / "dragonsdr.json"
        return json.loads(status.read_text())

    def _restarted(self):
        path = self.box / "restarted"
        return path.read_text().split() if path.exists() else []

    def _assert_left_alone(self):
        self.assertEqual(self._head(self.repo), self.before)
        self.assertEqual(self.cfg.read_text(), LICENSED_CFG)
        self.assertEqual(self._restarted(), [])

    def test_upgrades_without_touching_the_license(self):
        self._push({"dji_receiver.py": "v2\n"})
        stat = self.cfg.stat()
        result = self._upgrade()
        self.assertEqual(result["state"], "completed", result)
        self.assertEqual((self.repo / "dji_receiver.py").read_text(), "v2\n")
        self.assertEqual(self.cfg.read_text(), LICENSED_CFG)
        after = self.cfg.stat()
        self.assertEqual((stat.st_ino, stat.st_mtime_ns, stat.st_mode), (after.st_ino, after.st_mtime_ns, after.st_mode))
        self.assertEqual(self._restarted(), ["dji-receiver.service", "dragonscope.service"])

    def test_already_up_to_date(self):
        self.assertEqual(self._upgrade()["state"], "up_to_date")
        self._assert_left_alone()

    def test_refuses_when_upstream_changed_the_config(self):
        self._push({"dragonscope.cfg": '{"license_key": "CHANGE_ME", "new": 1}\n'})
        self.assertEqual(self._upgrade()["state"], "refused")
        self._assert_left_alone()

    def test_refuses_other_local_edits(self):
        self._push({"dji_receiver.py": "v2\n"})
        (self.repo / "dji_receiver.py").write_text("mine\n")
        self.assertEqual(self._upgrade()["state"], "refused")
        self._assert_left_alone()

    def test_refuses_kits_running_the_older_repo(self):
        self._push({"dji_receiver.py": "v2\n"})
        (self.box / "runs_from").write_text(f"{self.box}/WarDragon/antsdr_dji_droneid")
        self.assertEqual(self._upgrade()["state"], "refused")
        self._assert_left_alone()

    def test_stopped_services_stay_stopped(self):
        self._push({"dji_receiver.py": "v2\n"})
        (self.box / "active").write_text("dji-receiver.service\n")
        self.assertEqual(self._upgrade()["state"], "completed")
        self.assertEqual(self._restarted(), ["dji-receiver.service"])

    def test_changed_service_file_is_pointed_out(self):
        self._push({"dragonscope.service": "v2\n"})
        result = self._upgrade()
        self.assertEqual(result["state"], "completed_with_warnings")
        self.assertIn("service files changed", result["warnings"][0])


class DragonSdrUpdateCheckTests(unittest.TestCase):
    def _check(self, name, create=True):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / name
            if create:
                path.mkdir()
            with patch("wardragon_console.updates._api_get", return_value={"sha": "b" * 40}), \
                 patch("wardragon_console.updates._read_local_sha", return_value="a" * 40):
                return check_for_updates(Settings(dragonscope_dir=path))

    def test_reported(self):
        info = self._check("dragonsdr_dji_droneid")["dragonsdr"]
        self.assertEqual(info["repo"], "alphafox02/dragonsdr_dji_droneid")
        self.assertTrue(info["update_available"])

    def test_left_out_for_older_repo_or_no_repo(self):
        self.assertNotIn("dragonsdr", self._check("antsdr_dji_droneid"))
        self.assertNotIn("dragonsdr", self._check("dragonsdr_dji_droneid", create=False))


class EveryTargetIsWiredUpTests(unittest.TestCase):
    def test_targets(self):
        sudoers = (ROOT / "packaging" / "sudoers-wardragon-console").read_text()
        script = (ROOT / "src" / "wardragon_console" / "static" / "app.js").read_text()
        for target in TARGETS:
            with self.subTest(target=target):
                self.assertIn(f"/usr/local/bin/wardragon-upgrade start {target}\n", sudoers)
                self.assertIn(f'["{target}", ', script)
                self.assertIn(f"  {target}: \"Upgrade ", script)


if __name__ == "__main__":
    unittest.main()
