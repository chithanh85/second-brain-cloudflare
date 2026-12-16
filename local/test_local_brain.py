import ctypes
import importlib.util
import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

MODULE_PATH = Path(__file__).with_name("local_brain.py")
SPEC = importlib.util.spec_from_file_location("local_brain", MODULE_PATH)
brain = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(brain)


class ReplicaHandler(BaseHTTPRequestHandler):
    records = {}

    def log_message(self, format, *args):
        return

    def _json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self.path.startswith("/sync/changes"):
            return self._json({"error": "not found"}, 404)
        from urllib.parse import parse_qs, urlparse
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        after_ms = int(query.get("after_ms", ["0"])[0])
        after_id = query.get("after_id", [""])[0]
        limit = int(query.get("limit", ["100"])[0])
        items = sorted(
            self.records.values(),
            key=lambda item: (int(item["updated_at"]), str(item["id"])),
        )
        items = [
            item for item in items
            if int(item["updated_at"]) > after_ms
            or (int(item["updated_at"]) == after_ms and str(item["id"]) > after_id)
        ][:limit]
        last = items[-1] if items else None
        self._json({
            "records": items,
            "next_after_ms": int(last["updated_at"]) if last else after_ms,
            "next_after_id": str(last["id"]) if last else after_id,
            "has_more": len(items) == limit,
        })

    def do_POST(self):
        if self.path != "/sync/upsert":
            return self._json({"error": "not found"}, 404)
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length) or b"{}")
        outcomes = []
        for record in payload.get("records", []):
            existing = self.records.get(record["id"])
            existing_updated = int(existing["updated_at"]) if existing else 0
            incoming_updated = int(record["updated_at"])
            if existing_updated > incoming_updated:
                outcomes.append({
                    "id": record["id"],
                    "status": "stale",
                    "remote_updated_at": existing_updated,
                })
                continue
            status = "updated" if existing else "inserted"
            self.records[record["id"]] = dict(record)
            outcomes.append({
                "id": record["id"],
                "status": status,
                "remote_updated_at": incoming_updated,
            })
        self._json({"ok": True, "outcomes": outcomes})


class LocalBrainSyncTests(unittest.TestCase):
    def setUp(self):
        ReplicaHandler.records = {}
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), ReplicaHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.remote_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_global_memory_syncs_both_directions(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            brain.remember(
                "Local decision",
                "Local detail",
                tags=["local"],
                entry_type="decision",
                scope="global",
                global_root=root,
            )
            local_file = next((root / "lessons").glob("*.md"))
            local_text = local_file.read_text(encoding="utf-8")
            self.assertIn("**Memory ID:**", local_text)

            ReplicaHandler.records["cloud-1"] = {
                "id": "cloud-1",
                "content": "Cloud durable note",
                "tags": ["cloud"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": 1_700_000_000_000,
                "updated_at": 1_700_000_000_000,
                "deleted_at": None,
            }

            summary = brain.sync_global(
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(summary["pulled"], 1)
            self.assertGreaterEqual(summary["pushed"], 1)
            self.assertIn("cloud-1", ReplicaHandler.records)
            state_path = root / brain.SYNC_STATE_FILE
            self.assertTrue(state_path.exists())

            pulled_files = list((root / "lessons").glob("*cloud*.md"))
            self.assertEqual(len(pulled_files), 1)
            self.assertIn("Cloud durable note", pulled_files[0].read_text(encoding="utf-8"))

            # Simulate a crash after files were written but before sync-state survived.
            # A new pull must adopt matching files rather than create conflicts/duplicates.
            state_path.unlink()
            summary = brain.sync_global(
                pull=True,
                push=False,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(summary["conflicts_local_wins"], 0)
            self.assertEqual(len(list((root / "lessons").glob("*cloud*.md"))), 1)

            remote = dict(ReplicaHandler.records["cloud-1"])
            remote["content"] = "Cloud durable note updated"
            remote["updated_at"] = max(int(item["updated_at"]) for item in ReplicaHandler.records.values()) + 10_000
            ReplicaHandler.records["cloud-1"] = remote

            summary = brain.sync_global(
                pull=True,
                push=False,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(summary["pulled"], 1)
            self.assertIn("updated", pulled_files[0].read_text(encoding="utf-8"))

    def test_new_memory_date_is_timezone_aware(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            p = brain.remember("Clock test", "Explicit offset", scope="global", global_root=root)
            date_line = next(line for line in p.read_text(encoding="utf-8").splitlines()
                             if line.startswith("**Date:** "))
            parsed = brain.datetime.fromisoformat(date_line[len("**Date:** "):])
            self.assertIsNotNone(parsed.utcoffset())
            record = brain._memory_record_from_file(p)
            self.assertLessEqual(abs(record["created_at"] - int(brain.time.time()*1000)), 5000)

    def test_future_cursor_recovery_and_followup_cloud_write(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            store = brain._store("global", global_root=root)
            now = int(brain.time.time()*1000)
            future = now + 7*60*60*1000
            brain._save_sync_state(store, {"version":1,"after_ms":future,"after_id":"future","records":{}})
            def record(id, stamp):
                return {"id":id,"content":"Memory "+id,"tags":["test"],"source":"cloud",
                        "origin":"cloud","created_at":stamp,"updated_at":stamp,"deleted_at":None}
            ReplicaHandler.records["missed"] = record("missed", now-60_000)
            ReplicaHandler.records["future"] = record("future", future)
            summary = brain.sync_global(pull=True,push=False,global_root=root,
                remote_url=self.remote_url,token="test-token",limit=1)
            self.assertEqual(summary["pulled"],2)
            self.assertTrue(list(root.glob("sync-state.json.future-cursor-*.bak")))
            state = brain._load_sync_state(store)
            self.assertLess(state["after_ms"], future)
            ReplicaHandler.records["next"] = record("next", state["after_ms"]+1)
            summary = brain.sync_global(pull=True,push=False,global_root=root,
                remote_url=self.remote_url,token="test-token",limit=1)
            self.assertEqual(summary["pulled"],1)
            self.assertEqual(set(brain._scan_global_records(store)),{"missed","future","next"})
            self.assertEqual(summary["deleted_local"],0)
            self.assertLess(brain._load_sync_state(store)["after_ms"],future)

    def test_legacy_cursor_recovers_missed_records_after_clock_catches_up(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            store = brain._store("global", global_root=root)
            now = int(brain.time.time() * 1000)
            legacy_cursor = now - 60_000
            missed_ts = legacy_cursor - 3_600_000
            brain._save_sync_state(
                store,
                {"version": 1, "after_ms": legacy_cursor, "after_id": "legacy-future", "records": {}},
            )
            ReplicaHandler.records["missed-before-catchup"] = {
                "id": "missed-before-catchup",
                "content": "Missed cloud write while legacy cursor was ahead",
                "tags": ["migration"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": missed_ts,
                "updated_at": missed_ts,
                "deleted_at": None,
            }

            orig_remote_request = brain._remote_request
            calls = {"n": 0}

            def fail_second_page(*args, **kwargs):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise RuntimeError("simulated mid-migration failure")
                return orig_remote_request(*args, **kwargs)

            ReplicaHandler.records["missed-page2"] = {
                "id": "missed-page2",
                "content": "Second missed write during failed migration",
                "tags": ["migration"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": missed_ts + 1000,
                "updated_at": missed_ts + 1000,
                "deleted_at": None,
            }
            with mock.patch.object(brain, "_remote_request", side_effect=fail_second_page):
                with self.assertRaises(RuntimeError):
                    brain.sync_global(
                        pull=True,
                        push=False,
                        global_root=root,
                        remote_url=self.remote_url,
                        token="test-token",
                        limit=1,
                    )

            mid_state = brain._load_sync_state(store)
            self.assertFalse(mid_state.get("timezone_cursor_migrated", False))

            summary = brain.sync_global(
                pull=True,
                push=False,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
                limit=1,
            )
            self.assertEqual(summary["pulled"], 1)
            self.assertEqual(
                set(brain._scan_global_records(store)),
                {"missed-before-catchup", "missed-page2"},
            )
            migrated_state = brain._load_sync_state(store)
            self.assertTrue(migrated_state.get("timezone_cursor_migrated"))

            for bak in root.glob("sync-state.json.future-cursor-*.bak"):
                bak.unlink()

            again = brain.sync_global(
                pull=True,
                push=False,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(again["pulled"], 0)
            self.assertEqual(list(root.glob("sync-state.json.future-cursor-*.bak")), [])

    def test_deleting_future_dated_cloud_record_does_not_resurrect(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            now = int(brain.time.time() * 1000)
            future = now + 7 * 60 * 60 * 1000
            ReplicaHandler.records["future-del-mono"] = {
                "id": "future-del-mono",
                "content": "Future cloud entry monotonic tombstone",
                "tags": ["tombstone"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": now,
                "updated_at": future,
                "deleted_at": None,
            }
            ReplicaHandler.records["future-del-legacy"] = {
                "id": "future-del-legacy",
                "content": "Future cloud entry non-monotonic tombstone",
                "tags": ["tombstone"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": now,
                "updated_at": future + 1000,
                "deleted_at": None,
            }

            first = brain.sync_global(
                pull=True,
                push=True,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(first["pulled"], 2)

            # Monotonic server tombstone (> prior future timestamp) and legacy non-monotonic tombstone (Date.now())
            ReplicaHandler.records["future-del-mono"].update({
                "updated_at": future + 1,
                "deleted_at": now + 5000,
                "content": None,
            })
            ReplicaHandler.records["future-del-legacy"].update({
                "updated_at": now + 6000,
                "deleted_at": now + 6000,
                "content": None,
            })

            second = brain.sync_global(
                pull=True,
                push=True,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(second["deleted_local"], 2)
            self.assertEqual(second["pushed"], 0)
            self.assertEqual(second["conflicts_local_wins"], 0)
            self.assertEqual(list((root / "lessons").glob("*.md")), [])
            self.assertEqual(len(list((root / "sync-trash").glob("*.md"))), 2)
            self.assertIsNotNone(ReplicaHandler.records["future-del-mono"]["deleted_at"])
            self.assertIsNotNone(ReplicaHandler.records["future-del-legacy"]["deleted_at"])

    def test_legacy_persisted_deleted_state_with_unchanged_file_does_not_resurrect(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            store = brain._store("global", global_root=root)
            now = int(brain.time.time() * 1000)
            tombstone_ts = now - 3_600_000
            local_path = brain.remember(
                "Legacy zombie note",
                "Unchanged local file left behind by legacy pull-only",
                tags=["tombstone"],
                scope="global",
                global_root=root,
            )
            record = brain._memory_record_from_file(local_path)
            memory_id = record["id"]

            # Simulate legacy pull-only leaving file intact while recording deleted=True
            # AND cursor already at/beyond the tombstone (after_ms == tombstone_ts),
            # so pull returns 0 records and push must still honor persisted deleted=True.
            brain._save_sync_state(
                store,
                {
                    "version": 1,
                    "after_ms": tombstone_ts,
                    "after_id": memory_id,
                    "timezone_cursor_migrated": True,
                    "records": {
                        memory_id: {
                            "path": str(local_path),
                            "hash": record["hash"],
                            "remote_updated_at": tombstone_ts,
                            "deleted": True,
                        }
                    },
                },
            )
            ReplicaHandler.records[memory_id] = {
                "id": memory_id,
                "content": None,
                "tags": [],
                "source": "cloud",
                "origin": "cloud",
                "created_at": tombstone_ts - 10_000,
                "updated_at": tombstone_ts,
                "deleted_at": tombstone_ts,
            }

            result = brain.sync_global(
                pull=True,
                push=True,
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(result["deleted_local"], 1)
            self.assertEqual(result["pushed"], 0)
            self.assertEqual(result["conflicts_local_wins"], 0)
            self.assertFalse(local_path.exists())
            self.assertEqual(len(list((root / "sync-trash").glob("*.md"))), 1)
            self.assertIsNotNone(ReplicaHandler.records[memory_id]["deleted_at"])

    def test_auto_scope_defaults_global_and_supports_namespace_tags(self):
        with tempfile.TemporaryDirectory() as temp:
            tmp = Path(temp)
            global_root = tmp / "global_brain"
            repo_root = tmp / "repo"
            (repo_root / ".git").mkdir(parents=True)

            # Without explicit repo_root, scope="auto" must target global store, never cwd repo
            orig_cwd = os.getcwd()
            try:
                os.chdir(repo_root)
                store_default = brain._store_for_write(scope="auto", repo_root=None, global_root=global_root)
                self.assertEqual(store_default["scope"], "global")
            finally:
                os.chdir(orig_cwd)

            # With explicit repo_root, scope="auto" targets repo and formats wiki/lessons index link
            store_repo = brain._store_for_write(scope="auto", repo_root=repo_root, global_root=global_root)
            self.assertEqual(store_repo["scope"], "repo")
            many_tags = [f"t{i}" for i in range(25)] + ["repo:quant-platform"]
            remembered = brain.remember(
                "Namespace test",
                "Check repo:quant-platform colon tags and 20 tag limit",
                tags=many_tags,
                entry_type="decision",
                scope="auto",
                repo_root=repo_root,
                global_root=global_root,
            )
            record = brain._memory_record_from_file(Path(remembered))
            self.assertEqual(len(record["tags"]), 20)
            self.assertIn("repo:quant-platform", (repo_root / "docs" / "wiki-index.md").read_text(encoding="utf-8"))
            self.assertIn("wiki/lessons/", (repo_root / "docs" / "wiki-index.md").read_text(encoding="utf-8"))

    def test_auto_recall_filters_foreign_repo_tags_in_global_store(self):
        with tempfile.TemporaryDirectory() as temp:
            tmp = Path(temp)
            global_root = tmp / "global_brain"
            repo_root = tmp / "quant-platform"
            (repo_root / ".git").mkdir(parents=True)

            brain.remember(
                "Sharedterm quant decision",
                "Local repo note with sharedterm",
                tags=["repo:quant-platform"],
                scope="repo",
                repo_root=repo_root,
                global_root=global_root,
            )
            brain.remember(
                "Sharedterm infra decision",
                "Global infra note with sharedterm",
                tags=["scope:infra"],
                scope="global",
                global_root=global_root,
            )
            brain.remember(
                "Sharedterm untagged global",
                "Untagged note with sharedterm",
                tags=["misc"],
                scope="global",
                global_root=global_root,
            )
            brain.remember(
                "Sharedterm f2fsimple note",
                "Foreign repo note with sharedterm",
                tags=["repo:f2fsimple", "decision"],
                scope="global",
                global_root=global_root,
            )

            auto_hits = brain.recall(
                "sharedterm",
                limit=10,
                scope="auto",
                repo_root=repo_root,
                global_root=global_root,
            )
            auto_summaries = {item["summary"] for item in auto_hits}
            self.assertIn("Lesson: Sharedterm quant decision", auto_summaries)
            self.assertIn("Lesson: Sharedterm infra decision", auto_summaries)
            self.assertIn("Lesson: Sharedterm untagged global", auto_summaries)
            self.assertNotIn("Lesson: Sharedterm f2fsimple note", auto_summaries)

            global_hits = brain.recall(
                "sharedterm",
                limit=10,
                scope="global",
                global_root=global_root,
            )
            global_summaries = {item["summary"] for item in global_hits}
            self.assertIn("Lesson: Sharedterm f2fsimple note", global_summaries)

    def test_remote_request_requires_configured_url(self):
        previous = os.environ.pop("SECOND_BRAIN_REMOTE_URL", None)
        try:
            with self.assertRaisesRegex(ValueError, "SECOND_BRAIN_REMOTE_URL"):
                brain._remote_request("GET", "/sync/changes", "test-token")
        finally:
            if previous is not None:
                os.environ["SECOND_BRAIN_REMOTE_URL"] = previous

    def test_sync_lock_rejects_concurrent_run_and_releases_cleanly(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            store = brain._store("global", global_root=root)
            brain._save_sync_state(
                store,
                {"version": 1, "after_ms": 42, "after_id": "seed", "records": {}},
            )
            ReplicaHandler.records["cloud-lock"] = {
                "id": "cloud-lock",
                "content": "Cloud lock test note",
                "tags": ["lock"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": 1_700_000_100_000,
                "updated_at": 1_700_000_100_000,
                "deleted_at": None,
            }

            with brain._sync_lock(store):
                with self.assertRaises(brain.SyncLockError):
                    brain.sync_global(
                        global_root=root,
                        remote_url=self.remote_url,
                        token="test-token",
                    )
                state_during = json.loads((root / brain.SYNC_STATE_FILE).read_text(encoding="utf-8"))
                self.assertEqual(state_during["after_ms"], 42)

            self.assertTrue((root / "sync.lock").exists())
            summary = brain.sync_global(
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(summary["pulled"], 1)

    def test_save_sync_state_preserves_existing_file_on_replace_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            store = brain._store("global", global_root=root)
            brain._save_sync_state(
                store,
                {"version": 1, "after_ms": 123, "after_id": "init", "records": {}},
            )

            with mock.patch("os.replace", side_effect=OSError("simulated replace error")):
                with self.assertRaises(OSError):
                    brain._save_sync_state(
                        store,
                        {"version": 1, "after_ms": 999, "after_id": "new", "records": {}},
                    )

            saved = json.loads((root / brain.SYNC_STATE_FILE).read_text(encoding="utf-8"))
            self.assertEqual(saved["after_ms"], 123)
            self.assertEqual(saved["after_id"], "init")
            self.assertEqual(list(root.glob("*.tmp")), [])

    @unittest.skipUnless(os.name == "nt", "Windows PowerShell runner test")
    def test_powershell_runner_end_to_end_stderr_preflight_and_rotation(self):
        script_path = Path(__file__).with_name("sync-second-brain.ps1")
        with tempfile.TemporaryDirectory() as temp:
            tmp = Path(temp)
            temp_cwd = tmp / "other_cwd"
            temp_cwd.mkdir(parents=True)
            home_dir = tmp / "home"
            home_dir.mkdir(parents=True)
            global_root = home_dir / "sb_global"
            lessons_dir = global_root / "lessons"
            (lessons_dir / "malformed.md").mkdir(parents=True)

            base_env = os.environ.copy()
            base_env["USERPROFILE"] = str(home_dir)
            base_env["HOME"] = str(home_dir)
            base_env["SECOND_BRAIN_GLOBAL_ROOT"] = "~/sb_global"
            base_env["SECOND_BRAIN_REMOTE_URL"] = self.remote_url
            base_env["SECOND_BRAIN_SKIP_USER_ENV"] = "1"

            def run_ps(extra_args=None, env_overrides=None):
                env = base_env.copy()
                if env_overrides:
                    env.update(env_overrides)
                cmd = [
                    "powershell.exe",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(script_path),
                ]
                if extra_args:
                    cmd.extend(extra_args)
                return subprocess.run(
                    cmd,
                    cwd=str(temp_cwd),
                    env=env,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )

            # Sub-case A: Happy path + ~ global root + Python stderr warning without PS 5.1 NativeCommandError
            ReplicaHandler.records["cloud-vn"] = {
                "id": "cloud-vn",
                "content": "Bản ghi tiếng Việt kiểm thử đồng bộ",
                "tags": ["vn"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": 1_700_000_200_000,
                "updated_at": 1_700_000_200_000,
                "deleted_at": None,
            }
            res_a = run_ps(env_overrides={"SECOND_BRAIN_TOKEN": "test-token"})
            self.assertEqual(res_a.returncode, 0, msg=res_a.stdout + res_a.stderr)
            pulled_files = [p for p in lessons_dir.glob("*.md") if p.is_file()]
            self.assertTrue(
                any("Bản ghi tiếng Việt kiểm thử đồng bộ" in p.read_text(encoding="utf-8") for p in pulled_files)
            )
            log_path = global_root / "sync.log"
            log_bytes = log_path.read_bytes()
            self.assertFalse(log_bytes.startswith(b"\xef\xbb\xbf"))
            log_text_a = log_bytes.decode("utf-8")
            self.assertIn("starting mode=sync", log_text_a)
            self.assertIn("Warning: skipped malformed memory", log_text_a)
            self.assertIn("Sync complete: pulled=1", log_text_a)
            self.assertIn("exit=0", log_text_a)

            # Sub-case B: Preflight missing token error logged to sync.log
            res_b = run_ps(env_overrides={"SECOND_BRAIN_TOKEN": ""})
            self.assertEqual(res_b.returncode, 1, msg=res_b.stdout + res_b.stderr)
            log_text_b = log_path.read_text(encoding="utf-8")
            self.assertIn("ERROR:", log_text_b)
            self.assertIn("SECOND_BRAIN_TOKEN", log_text_b)
            self.assertIn("exit=1", log_text_b)

            # Sub-case C: Lock contention exits with code 3 and logs error
            store = brain._store("global", global_root=global_root)
            with brain._sync_lock(store):
                res_c = run_ps(env_overrides={"SECOND_BRAIN_TOKEN": "test-token"})
            self.assertEqual(res_c.returncode, 3, msg=res_c.stdout + res_c.stderr)
            log_text_c = log_path.read_text(encoding="utf-8")
            self.assertIn("Second Brain sync already in progress", log_text_c)
            self.assertIn("exit=3", log_text_c)

            # Sub-case D: Log rotation + exclusive-locked sync.log best-effort isolation
            res_d1 = run_ps(
                extra_args=["-MaxLogBytes", "128"],
                env_overrides={"SECOND_BRAIN_TOKEN": "test-token"},
            )
            self.assertEqual(res_d1.returncode, 0, msg=res_d1.stdout + res_d1.stderr)
            self.assertTrue((global_root / "sync.log.1").exists())
            self.assertTrue(log_path.exists())

            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CreateFileW.argtypes = [
                wintypes.LPCWSTR,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.LPVOID,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.HANDLE,
            ]
            kernel32.CreateFileW.restype = wintypes.HANDLE
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL

            invalid_handle = wintypes.HANDLE(-1).value
            handle = kernel32.CreateFileW(
                str(log_path),
                0x40000000,  # GENERIC_WRITE
                0,           # exclusive share mode
                None,
                3,           # OPEN_EXISTING
                0x80,        # FILE_ATTRIBUTE_NORMAL
                None,
            )
            self.assertNotEqual(handle, invalid_handle, msg=f"CreateFileW failed: {ctypes.get_last_error()}")
            try:
                ReplicaHandler.records["cloud-locked-log"] = {
                    "id": "cloud-locked-log",
                    "content": "Pulled while sync.log is exclusively locked",
                    "tags": ["locked-log"],
                    "source": "cloud",
                    "origin": "cloud",
                    "created_at": 1_700_000_300_000,
                    "updated_at": 1_700_000_300_000,
                    "deleted_at": None,
                }
                res_d2 = run_ps(
                    extra_args=["-MaxLogBytes", "64"],
                    env_overrides={"SECOND_BRAIN_TOKEN": "test-token"},
                )
            finally:
                kernel32.CloseHandle(handle)

            self.assertEqual(res_d2.returncode, 0, msg=res_d2.stdout + res_d2.stderr)
            pulled_after = [p for p in lessons_dir.glob("*.md") if p.is_file()]
            self.assertTrue(
                any("Pulled while sync.log is exclusively locked" in p.read_text(encoding="utf-8") for p in pulled_after)
            )

    @unittest.skipUnless(os.name == "nt", "Windows PowerShell runner test")
    def test_powershell_runner_resolves_relative_global_root_after_set_location(self):
        script_path = Path(__file__).with_name("sync-second-brain.ps1")
        local_brain_path = Path(__file__).with_name("local_brain.py")
        with tempfile.TemporaryDirectory() as temp:
            tmp = Path(temp)
            proc_cwd = tmp / "proc_cwd"
            alt_cwd = tmp / "alt_cwd"
            proc_cwd.mkdir(parents=True)
            alt_cwd.mkdir(parents=True)

            env = os.environ.copy()
            env["SECOND_BRAIN_GLOBAL_ROOT"] = "./rel_brain"
            env["SECOND_BRAIN_TOKEN"] = "test-token"
            env["SECOND_BRAIN_REMOTE_URL"] = self.remote_url
            env["SECOND_BRAIN_SKIP_USER_ENV"] = "1"

            ReplicaHandler.records["cloud-rel"] = {
                "id": "cloud-rel",
                "content": "Relative global root parity note",
                "tags": ["rel-root"],
                "source": "cloud",
                "origin": "cloud",
                "created_at": 1_700_000_400_000,
                "updated_at": 1_700_000_400_000,
                "deleted_at": None,
            }

            py_root = subprocess.run(
                ["python", str(local_brain_path), "global-root"],
                cwd=str(alt_cwd),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            )
            expected_root = (alt_cwd / "rel_brain").resolve()
            self.assertEqual(Path(py_root.stdout.strip()), expected_root)

            ps_cmd = f"Set-Location -LiteralPath '{alt_cwd}'; & '{script_path}'"
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
                cwd=str(proc_cwd),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
            self.assertFalse((proc_cwd / "rel_brain").exists())
            self.assertTrue((expected_root / brain.SYNC_STATE_FILE).exists())
            self.assertTrue((expected_root / "sync.log").exists())
            self.assertTrue((expected_root / brain.SYNC_LOCK_FILE).exists())
            pulled = list((expected_root / "lessons").glob("*.md"))
            self.assertEqual(len(pulled), 1)
            self.assertIn("Relative global root parity note", pulled[0].read_text(encoding="utf-8"))

    def test_sync_global_skips_initial_scan_and_state_writes_on_noop(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            local_file = brain.remember(
                "Synced note",
                "Original detail",
                tags=["perf"],
                scope="global",
                global_root=root,
            )
            init_summary = brain.sync_global(
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )
            self.assertEqual(init_summary["pushed"], 1)
            # Advance pull cursor past the newly pushed record (steady-state baseline)
            brain.sync_global(
                global_root=root,
                remote_url=self.remote_url,
                token="test-token",
            )

            orig_scan = brain._scan_global_records
            orig_replace = os.replace
            with mock.patch.object(brain, "_scan_global_records", wraps=orig_scan) as scan_spy, \
                 mock.patch("os.replace", wraps=orig_replace) as replace_spy:
                noop_both = brain.sync_global(
                    pull=True,
                    push=True,
                    global_root=root,
                    remote_url=self.remote_url,
                    token="test-token",
                )
                self.assertEqual(noop_both["pulled"], 0)
                self.assertEqual(noop_both["pushed"], 0)
                self.assertEqual(scan_spy.call_count, 1)
                self.assertEqual(replace_spy.call_count, 0)

                scan_spy.reset_mock()
                replace_spy.reset_mock()
                noop_pull = brain.sync_global(
                    pull=True,
                    push=False,
                    global_root=root,
                    remote_url=self.remote_url,
                    token="test-token",
                )
                self.assertEqual(noop_pull["pulled"], 0)
                self.assertEqual(scan_spy.call_count, 0)
                self.assertEqual(replace_spy.call_count, 0)

                # Corrupt state file (JSON and invalid UTF-8) must still be recovered and persisted
                state_path = root / brain.SYNC_STATE_FILE
                state_path.write_text("{not-json", encoding="utf-8")
                replace_spy.reset_mock()
                brain.sync_global(
                    pull=True,
                    push=False,
                    global_root=root,
                    remote_url=self.remote_url,
                    token="test-token",
                )
                self.assertGreaterEqual(replace_spy.call_count, 1)
                repaired = json.loads(state_path.read_text(encoding="utf-8"))
                self.assertEqual(repaired["version"], 1)

                state_path.write_bytes(b"\xff\xfe\x00")
                replace_spy.reset_mock()
                brain.sync_global(
                    pull=True,
                    push=False,
                    global_root=root,
                    remote_url=self.remote_url,
                    token="test-token",
                )
                self.assertGreaterEqual(replace_spy.call_count, 1)
                repaired_bin = json.loads(state_path.read_text(encoding="utf-8"))
                self.assertEqual(repaired_bin["version"], 1)

            # Mid-pull local edit must still be detected by fresh pre-push scan
            orig_remote = brain._remote_request

            def edit_during_pull(method, path, token, **kwargs):
                resp = orig_remote(method, path, token, **kwargs)
                if method == "GET" and path == "/sync/changes":
                    text = local_file.read_text(encoding="utf-8").replace("Original detail", "Edited during GET")
                    local_file.write_text(text, encoding="utf-8")
                return resp

            with mock.patch.object(brain, "_remote_request", side_effect=edit_during_pull):
                mid_edit = brain.sync_global(
                    pull=True,
                    push=True,
                    global_root=root,
                    remote_url=self.remote_url,
                    token="test-token",
                )
            self.assertEqual(mid_edit["pushed"], 1)
            mem_id = brain._memory_record_from_file(local_file)["id"]
            self.assertIn("Edited during GET", ReplicaHandler.records[mem_id]["content"])

    def test_recent_reads_only_top_limit_and_skips_unreadable_newest(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "brain"
            lessons_dir = root / "lessons"
            lessons_dir.mkdir(parents=True)
            for idx in range(1, 6):
                ext = "MD" if (os.name == "nt" and idx == 5) else "md"
                p = lessons_dir / f"2026121{idx}-note-{idx}.{ext}"
                p.write_text(
                    f"# Lesson: Note {idx}\n**Type:** lesson\n\nBody {idx}\n",
                    encoding="utf-8",
                )
                ts = 1_700_000_000 + idx
                os.utime(p, (ts, ts))

            bad_newest = lessons_dir / "20261219-bad-newest.md"
            bad_newest.write_bytes(b"\xff\xfe\x00")
            os.utime(bad_newest, (1_700_000_010, 1_700_000_010))

            orig_read_text = Path.read_text
            read_calls = []

            def counted_read_text(path_obj, *args, **kwargs):
                read_calls.append(path_obj.name)
                return orig_read_text(path_obj, *args, **kwargs)

            with mock.patch.object(Path, "read_text", autospec=True, side_effect=counted_read_text):
                items = brain.recent(limit=2, scope="global", global_root=root)

            self.assertEqual([item["summary"] for item in items], ["Lesson: Note 5", "Lesson: Note 4"])
            self.assertEqual(len(read_calls), 3)
            self.assertEqual(read_calls[0], "20261219-bad-newest.md")

            read_calls.clear()
            with mock.patch.object(Path, "read_text", autospec=True, side_effect=counted_read_text):
                empty = brain.recent(limit=0, scope="global", global_root=root)
            self.assertEqual(empty, [])
            self.assertEqual(read_calls, [])

            # PermissionError on one store's brain_dir must skip that store and still return global memories
            repo_dir = Path(temp) / "denied_repo"
            (repo_dir / ".git").mkdir(parents=True)
            (repo_dir / "docs" / "wiki" / "lessons").mkdir(parents=True)
            orig_scandir = os.scandir

            def scandir_with_denied_repo(path):
                if Path(path) == (repo_dir / "docs" / "wiki" / "lessons"):
                    raise PermissionError("simulated access denied")
                return orig_scandir(path)

            with mock.patch("os.scandir", side_effect=scandir_with_denied_repo):
                auto_items = brain.recent(limit=2, scope="auto", repo_root=repo_dir, global_root=root)
            self.assertEqual([item["summary"] for item in auto_items], ["Lesson: Note 5", "Lesson: Note 4"])


if __name__ == "__main__":
    unittest.main()
