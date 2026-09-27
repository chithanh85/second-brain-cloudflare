import importlib.util
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
