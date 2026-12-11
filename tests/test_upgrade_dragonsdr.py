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
  *" fetch "*|*" clone "*)
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$SANDBOX/upstream.insteadOf"
    export GIT_CONFIG_VALUE_0="https://github.com/alphafox02/dragonsdr_dji_droneid.git" ;;
esac
exec "$@"
"""

SYSTEMCTL = """#!/bin/bash
svc="${@: -1}"
case "$1" in
  is-active) grep -qx "$svc" "$SANDBOX/active" ;;
  show)
    case "$3" in
      ExecStart) echo "argv[]=/usr/bin/python3 $(cat "$SANDBOX/runs_from")/x.py" ;;
      MainPID) if [[ -e "$SANDBOX/crashing" ]]; then echo $RANDOM; else echo 42; fi ;;
    esac ;;
  restart) echo "$2" >> "$SANDBOX/restarted" ;;
esac
"""


INSTALL = """#!/bin/bash
args=()
while (($#)); do
  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac
done
exec /usr/bin/install "${args[@]}"
"""


class SandboxTestCase(unittest.TestCase):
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
        for name, body in {"runuser": RUNUSER, "systemctl": SYSTEMCTL, "install": INSTALL, "ss": "#!/bin/sh\n", "sleep": "#!/bin/sh\n"}.items():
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
            "UNIT_DIR=/etc/systemd/system\n": f"UNIT_DIR={self.box}/units\n",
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


class DragonSdrUpgradeTests(SandboxTestCase):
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


class MoveFromAntsdrTests(SandboxTestCase):
    """A kit still running from antsdr_dji_droneid."""

    def setUp(self):
        super().setUp()
        shutil.rmtree(self.repo)
        self._push({"dji-receiver.service": "new\n", "dragonscope.service": "new\n"})
        self.old = self.box / "WarDragon" / "antsdr_dji_droneid"
        self._git(self.box, "clone", "-q", str(self.upstream), str(self.old))
        receiver = 'add_argument("--mode", choices=["legacy", "new"],\n    default="new", help="x")\n'
        (self.old / "dji_receiver.py").write_text(receiver)
        self._git(self.old, "commit", "-qam", "old receiver")
        self._git(self.old, "update-ref", "refs/remotes/origin/main", "HEAD")
        self._git(self.old, "remote", "set-url", "origin", "https://github.com/alphafox02/antsdr_dji_droneid.git")
        self.old_cfg = self.old / "dragonscope.cfg"
        self.old_cfg.write_text(LICENSED_CFG)
        self.old_cfg.chmod(0o600)
        (self.box / "runs_from").write_text(str(self.old))
        self.units = self.box / "units"
        self.units.mkdir()
        for name, script in {"dji-receiver": "dji_receiver.py", "dragonscope": "dragonscope.py"}.items():
            (self.units / f"{name}.service").write_text(f"ExecStart=/usr/bin/python3 {self.old}/{script}\n")
        self.console = self.units / "wardragon-console.service"
        self.console.write_text(f"User=dragon\nEnvironment=WARDRAGON_DRAGONSCOPE_DIR={self.old}\n")
        self.units_before = self._units()

    def _units(self):
        return {p.name: p.read_text() for p in self.units.iterdir()}

    def _assert_left_alone(self):
        self.assertEqual(self._units(), self.units_before)
        self.assertEqual(self.old_cfg.read_text(), LICENSED_CFG)

    def _assert_refused(self):
        self.assertEqual(self._upgrade()["state"], "refused")
        self._assert_left_alone()
        self.assertFalse(self.repo.exists())
        self.assertEqual(self._restarted(), [])

    def test_moves_over_with_the_license(self):
        result = self._upgrade()
        self.assertEqual(result["state"], "completed", result)
        self.assertEqual(self.cfg.read_text(), LICENSED_CFG)
        self.assertEqual(self.cfg.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.old_cfg.read_text(), LICENSED_CFG)
        self.assertEqual((self.units / "dji-receiver.service").read_text(), "new\n")
        self.assertEqual((self.units / "dragonscope.service").read_text(), "new\n")
        self.assertIn(f"WARDRAGON_DRAGONSCOPE_DIR={self.repo}\n", self.console.read_text())
        self.assertEqual(self._restarted(), ["dji-receiver.service", "dragonscope.service", "wardragon-console.service"])

    def test_goes_back_when_the_new_version_does_not_stay_up(self):
        (self.box / "crashing").touch()
        result = self._upgrade()
        self.assertEqual(result["state"], "failed")
        self.assertIn("put back", result["message"])
        self._assert_left_alone()
        self.assertEqual(self._restarted()[-2:], ["dji-receiver.service", "dragonscope.service"])

    def test_config_already_in_the_new_folder_is_kept_aside(self):
        self._git(self.box, "clone", "-q", str(self.upstream), str(self.repo))
        self._git(self.repo, "remote", "set-url", "origin", "https://github.com/alphafox02/dragonsdr_dji_droneid.git")
        self.cfg.write_text("other\n")
        self.assertEqual(self._upgrade()["state"], "completed")
        self.assertEqual(self.cfg.read_text(), LICENSED_CFG)
        (aside,) = self.repo.glob("dragonscope.cfg.bak.*")
        self.assertEqual(aside.read_text(), "other\n")

    def test_stopped_dragonscope_stays_stopped(self):
        (self.box / "active").write_text("dji-receiver.service\n")
        self.assertEqual(self._upgrade()["state"], "completed")
        self.assertEqual((self.units / "dragonscope.service").read_text(), "new\n")
        self.assertNotIn("dragonscope.service", self._restarted())

    def test_refuses_receiver_that_may_need_legacy_firmware(self):
        (self.old / "dji_receiver.py").write_text('add_argument("--mode", default="dual")\n')
        self._git(self.old, "commit", "-qam", "older")
        self._git(self.old, "update-ref", "refs/remotes/origin/main", "HEAD")
        self._assert_refused()

    def test_refuses_live_legacy_link(self):
        (self.box / "bin" / "ss").write_text("#!/bin/sh\necho 172.31.100.1:5 172.31.100.2:41030\n")
        self._assert_refused()

    def test_refuses_edited_code(self):
        (self.old / "dji_receiver.py").write_text("mine\n")
        self._assert_refused()

    def test_refuses_local_commits(self):
        self._git(self.old, "commit", "-q", "--allow-empty", "-m", "mine")
        self._assert_refused()

    def test_refuses_customized_service(self):
        unit = self.units / "dji-receiver.service"
        for text in (f"ExecStart=/usr/bin/python3 {self.old}/dji_receiver.py --mode legacy\n",
                     f"Environment=ANTSDR_IP=1.2.3.4\nExecStart=/usr/bin/python3 {self.old}/dji_receiver.py\n"):
            with self.subTest(text=text):
                unit.write_text(text)
                self.units_before = self._units()
                self._assert_refused()

    def test_refuses_when_receiver_is_not_running(self):
        (self.box / "active").write_text("")
        self._assert_refused()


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

    def test_older_repo_is_offered_the_move(self):
        info = self._check("antsdr_dji_droneid")["dragonsdr"]
        self.assertEqual(info["replaces"], "antsdr_dji_droneid")
        self.assertTrue(info["update_available"])
        self.assertIsNone(info["compare_url"])

    def test_left_out_without_a_repo(self):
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
