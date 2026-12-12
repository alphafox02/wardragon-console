import importlib.machinery
import importlib.util
import io
import json
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from wardragon_console import firmware
from wardragon_console.settings import Settings

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = b"PK\x03\x04" + b"\x00" * 60


def _load_helper():
    path = ROOT / "packaging" / "wardragon-firmware"
    loader = importlib.machinery.SourceFileLoader("wardragon_firmware_helper", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


helper = _load_helper()


def _completed(returncode=0, stdout=b"", stderr=b""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class ConsoleFirmwareTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.helper = Path(self.tmp.name) / "wardragon-firmware"
        self.helper.write_text("#!/bin/sh\n", encoding="utf-8")
        self.patches = [
            patch.object(firmware, "HELPER", self.helper),
            patch.object(firmware, "STATE_DIR", Path(self.tmp.name)),
            patch.object(firmware, "_last_start", 0.0),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_remote_bind_without_permission_is_refused(self):
        settings = Settings(bind_host="0.0.0.0", allow_remote_restart=False)
        with self.assertRaises(PermissionError):
            firmware.detect(settings)
        with self.assertRaises(PermissionError):
            firmware.check_upload(settings, io.BytesIO(PACKAGE), len(PACKAGE), "")
        with self.assertRaises(PermissionError):
            firmware.start_install(settings, "/dev/ttyUSB0")

    def test_upload_validation(self):
        s = Settings()
        for data, length, port in [
            (b"", 0, ""),
            (b":10000000", 9, ""),  # a bare HEX file
            (PACKAGE, len(PACKAGE) + 10, ""),  # cut short
            (PACKAGE, len(PACKAGE), "/dev/../etc/passwd"),
            (PACKAGE, len(PACKAGE), "ttyUSB0"),
        ]:
            with self.assertRaises(ValueError, msg=(data[:4], length, port)):
                firmware.check_upload(s, io.BytesIO(data), length, port)
        with self.assertRaises(ValueError):
            firmware.check_upload(s, io.BytesIO(b""), firmware.MAX_PACKAGE_BYTES + 1, "")

    def test_check_pipes_package_to_pinned_command(self):
        reply = b'not json\n{"ok": true, "port": "/dev/ttyUSB0", "platform": {"name": "CC2652P1F_1M"}}\n'
        with patch("wardragon_console.firmware.subprocess.run", return_value=_completed(stdout=reply)) as run:
            result = firmware.check_upload(Settings(), io.BytesIO(PACKAGE), len(PACKAGE), "/dev/ttyUSB0")
        self.assertTrue(result["ok"])
        self.assertEqual(result["platform"]["name"], "CC2652P1F_1M")
        self.assertEqual(run.call_args.args[0], ["sudo", "-n", str(self.helper), "check", "/dev/ttyUSB0"])
        self.assertEqual(run.call_args.kwargs["input"], PACKAGE)

    def test_helper_failure_without_json_reports_stderr(self):
        with patch("wardragon_console.firmware.subprocess.run", return_value=_completed(1, stderr=b"sudo: a password is required\n")):
            result = firmware.detect(Settings())
        self.assertFalse(result["ok"])
        self.assertIn("password", result["error"])

    def test_missing_helper_reports_one_time_install(self):
        self.helper.unlink()
        result = firmware.detect(Settings())
        self.assertFalse(result["ok"])
        self.assertIn("install.sh", result["error"])

    def test_start_runs_pinned_command_and_rate_limits(self):
        with patch("wardragon_console.firmware.subprocess.run", return_value=_completed(stdout="started\n")) as run:
            run.return_value = subprocess.CompletedProcess(args=[], returncode=0, stdout="started\n", stderr="")
            result = firmware.start_install(Settings(), "/dev/ttyUSB0")
            again = firmware.start_install(Settings(), "/dev/ttyUSB0")
        self.assertTrue(result["ok"])
        self.assertEqual(run.call_args.args[0], ["sudo", "-n", str(self.helper), "start", "/dev/ttyUSB0"])
        self.assertFalse(again["ok"])

    def test_start_passes_helper_refusal(self):
        refusal = subprocess.CompletedProcess(args=[], returncode=3, stdout="", stderr="A software upgrade is in progress.\n")
        with patch("wardragon_console.firmware.subprocess.run", return_value=refusal):
            result = firmware.start_install(Settings(), "/dev/ttyUSB0")
        self.assertFalse(result["ok"])
        self.assertIn("software upgrade", result["error"])

    def test_start_rejects_bad_port(self):
        for port in ["", "ttyUSB0", "/dev/tty USB0", "/dev/../x"]:
            with self.assertRaises(ValueError):
                firmware.start_install(Settings(), port)

    def test_running_status_without_unit_is_interrupted(self):
        (Path(self.tmp.name) / "status.json").write_text(json.dumps({"state": "running"}), encoding="utf-8")
        with patch.object(firmware, "_unit_active", return_value=False):
            status = firmware.install_status()
        self.assertEqual(status["status"]["state"], "interrupted")


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name)
        self.patches = [
            patch.object(helper, "STATE_DIR", self.state),
            patch.object(helper, "require_droneid", return_value=None),
            patch.object(helper, "unit_active", return_value=False),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def run_cmd(self, func, *args, stdin=b""):
        out = io.StringIO()
        fake_stdin = io.TextIOWrapper(io.BytesIO(stdin))
        with patch("sys.stdout", out), patch("sys.stdin", fake_stdin):
            code = func(*args)
        lines = [json.loads(l) for l in out.getvalue().splitlines() if l.startswith("{")]
        return code, lines[-1] if lines else out.getvalue()

    def test_valid_port(self):
        self.assertTrue(helper.valid_port("/dev/ttyUSB0"))
        self.assertTrue(helper.valid_port("/dev/sniffle-ti0"))
        for bad in ["/dev/../etc/shadow", "ttyUSB0", "/dev/tty USB0", "/dev/a;b", "/dev/a/b"]:
            self.assertFalse(helper.valid_port(bad), bad)

    def test_old_droneid_is_refused(self):
        # require_droneid is patched in setUp; check a fresh copy of the helper.
        original = _load_helper()
        with patch.object(original, "droneid_version", return_value=(0, 3, 8)), \
             patch.object(Path, "is_file", return_value=True):
            why = original.require_droneid()
        self.assertIn("Upgrade droneid-go", why)
        with patch.object(original, "droneid_version", return_value=original.MIN_DRONEID), \
             patch.object(Path, "is_file", return_value=True):
            self.assertIsNone(original.require_droneid())

    def test_droneid_options_precede_the_file(self):
        done = subprocess.CompletedProcess(args=[], returncode=0, stdout='{"event": "check", "ok": true}\n', stderr="")
        with patch.object(helper.subprocess, "run", return_value=done) as run:
            helper.droneid_events(["check", "-port", "/dev/ttyUSB0", "/x/staged.wdpkg"], 5)
        argv = run.call_args.args[0]
        self.assertEqual(argv[1:], ["firmware", "check", "-json", "-port", "/dev/ttyUSB0", "/x/staged.wdpkg"])

    def test_check_rejects_non_package(self):
        code, reply = self.run_cmd(helper.cmd_check, None, stdin=b":10000000\n")
        self.assertEqual(code, 0)
        self.assertFalse(reply["ok"])
        self.assertFalse((self.state / "staged.wdpkg").exists())

    def test_check_refused_while_installing(self):
        with patch.object(helper, "unit_active", return_value=True):
            code, reply = self.run_cmd(helper.cmd_check, "/dev/ttyUSB0", stdin=PACKAGE)
        self.assertFalse(reply["ok"])
        self.assertIn("in progress", reply["error"])

    def test_check_stages_package_and_records_port(self):
        events = [
            {"event": "log", "msg": "passes the file checks"},
            {"event": "check", "ok": True, "device": {"name": "Sonoff", "port": "/dev/ttyUSB0"},
             "platform": {"name": "CC2652P1F_1M"}, "image_sha256": "ab", "bundle": {"name": "BLE firmware", "version": "1"}},
        ]
        with patch.object(helper, "droneid_events", return_value=events) as de:
            code, reply = self.run_cmd(helper.cmd_check, "/dev/ttyUSB0", stdin=PACKAGE)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["port"], "/dev/ttyUSB0")
        self.assertEqual(de.call_args.args[0], ["check", "-port", "/dev/ttyUSB0", str(self.state / "staged.wdpkg")])
        self.assertEqual((self.state / "staged.wdpkg").read_bytes(), PACKAGE)
        self.assertEqual(json.loads((self.state / "staged.json").read_text())["port"], "/dev/ttyUSB0")

    def test_failed_check_leaves_nothing_staged(self):
        with patch.object(helper, "droneid_events", return_value=[{"event": "error", "msg": "has nothing for a Sonoff"}]):
            code, reply = self.run_cmd(helper.cmd_check, None, stdin=PACKAGE)
        self.assertFalse(reply["ok"])
        self.assertIn("nothing for", reply["error"])
        self.assertFalse((self.state / "staged.wdpkg").exists())
        self.assertFalse((self.state / "staged.json").exists())

    def test_start_requires_package_checked_for_that_port(self):
        self.assertEqual(helper.cmd_start("/dev/ttyUSB0"), 5)  # nothing staged
        (self.state / "staged.wdpkg").write_bytes(PACKAGE)
        (self.state / "staged.json").write_text(json.dumps({"port": "/dev/ttyACM0"}))
        self.assertEqual(helper.cmd_start("/dev/ttyUSB0"), 5)
        self.assertEqual(helper.cmd_start("/dev/../x"), 2)

    def test_start_refused_during_software_upgrade(self):
        (self.state / "staged.wdpkg").write_bytes(PACKAGE)
        (self.state / "staged.json").write_text(json.dumps({"port": "/dev/ttyUSB0"}))
        with patch.object(helper, "unit_active", side_effect=lambda u: u == helper.UPGRADE_UNIT):
            self.assertEqual(helper.cmd_start("/dev/ttyUSB0"), 3)
        with patch.object(helper.subprocess, "run", return_value=_completed()) as run:
            self.assertEqual(helper.cmd_start("/dev/ttyUSB0"), 0)
        self.assertIn("--unit=wardragon-firmware", run.call_args.args[0])
        self.assertEqual(run.call_args.args[0][-3:], [helper.SELF, "run", "/dev/ttyUSB0"])

    def test_run_follows_droneid_and_writes_status(self):
        info = {"port": "/dev/ttyUSB0", "device": {"name": "Sonoff"}, "platform": {"name": "CC2652P1F_1M"},
                "package": {"name": "BLE firmware", "version": "1"}}
        (self.state / "staged.wdpkg").write_bytes(PACKAGE)
        (self.state / "staged.json").write_text(json.dumps(info))
        fake = self.state / "droneid"
        lines = [
            {"event": "log", "msg": "Stopping zmq-decoder.service"},
            {"event": "progress", "stage": "erase", "done": 0, "total": 100},
            {"event": "progress", "stage": "write", "done": 50, "total": 100},
            {"event": "progress", "stage": "write", "done": 100, "total": 100},
            {"event": "log", "msg": "WARNING: the radio heard no Bluetooth packets in 3 s"},
            {"event": "done", "result": {"heard_packets": 0, "platform": "CC2652P1F_1M"}},
        ]
        fake.write_text("#!/bin/sh\n" + "".join(f"echo '{json.dumps(l)}'\n" for l in lines))
        fake.chmod(0o755)
        with patch.object(helper, "DRONEID", fake), patch.object(helper.os, "geteuid", return_value=0):
            self.assertEqual(helper.cmd_run("/dev/ttyUSB0"), 0)
        status = json.loads((self.state / "status.json").read_text())
        self.assertEqual(status["state"], "completed_with_warnings")
        self.assertEqual(status["package"]["name"], "BLE firmware")
        self.assertEqual(status["build"], "CC2652P1F_1M")
        self.assertEqual(len(status["warnings"]), 1)
        self.assertIsNotNone(status["finished_at"])
        log = (self.state / "install.log").read_text()
        self.assertIn("Stopping zmq-decoder", log)
        self.assertFalse((self.state / "staged.wdpkg").exists())

    def test_run_reports_failure(self):
        (self.state / "staged.json").write_text(json.dumps({"port": "/dev/ttyUSB0"}))
        fake = self.state / "droneid"
        fake.write_text("#!/bin/sh\necho '{\"event\": \"error\", \"msg\": \"chip did not answer\"}'\nexit 1\n")
        fake.chmod(0o755)
        with patch.object(helper, "DRONEID", fake), patch.object(helper.os, "geteuid", return_value=0):
            helper.cmd_run("/dev/ttyUSB0")
        status = json.loads((self.state / "status.json").read_text())
        self.assertEqual(status["state"], "failed")
        self.assertEqual(status["message"], "chip did not answer")

    def test_run_without_result_event_is_failure(self):
        (self.state / "staged.json").write_text(json.dumps({"port": "/dev/ttyUSB0"}))
        fake = self.state / "droneid"
        fake.write_text("#!/bin/sh\necho crashed\nexit 2\n")
        fake.chmod(0o755)
        with patch.object(helper, "DRONEID", fake), patch.object(helper.os, "geteuid", return_value=0):
            helper.cmd_run("/dev/ttyUSB0")
        status = json.loads((self.state / "status.json").read_text())
        self.assertEqual(status["state"], "failed")

    def test_clean_exit_without_result_is_failure(self):
        (self.state / "staged.json").write_text(json.dumps({"port": "/dev/ttyUSB0"}))
        fake = self.state / "droneid"
        fake.write_text("#!/bin/sh\nexit 0\n")
        fake.chmod(0o755)
        with patch.object(helper, "DRONEID", fake), patch.object(helper.os, "geteuid", return_value=0):
            helper.cmd_run("/dev/ttyUSB0")
        self.assertEqual(json.loads((self.state / "status.json").read_text())["state"], "failed")


if __name__ == "__main__":
    unittest.main()
