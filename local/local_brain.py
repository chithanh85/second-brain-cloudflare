#!/usr/bin/env python3
"""
Local Second Brain — shared global + repo-scoped persistent memory.

Default scope behavior:
  remember --scope auto:
    - repo when --repo-root is supplied or cwd is inside a Git repo
    - global otherwise
  recall/recent/stats --scope auto:
    - repo + global when a repo can be resolved
    - global only otherwise

Global storage:
  SECOND_BRAIN_GLOBAL_ROOT when set, otherwise:
    Windows: %LOCALAPPDATA%/SecondBrain
    macOS/Linux: $XDG_DATA_HOME/second-brain or ~/.local/share/second-brain

Repo storage:
  <repo>/docs/wiki/lessons + <repo>/docs/wiki-index.md

Usage:
  python local_brain.py remember "topic" "detail" --scope global
  python local_brain.py remember "topic" "detail" --scope repo --repo-root D:\\Project\\repo
  python local_brain.py recall "query" --scope auto --repo-root D:\\Project\\repo
  python local_brain.py recent --scope global --limit 10
"""

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib import error as urllib_error
from urllib import parse as urllib_parse
from urllib import request as urllib_request

if os.name == "nt":
    import msvcrt
else:
    import fcntl

if (sys.stdout.encoding or "").lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

VALID_SCOPES = ("auto", "repo", "global")
DEFAULT_REMOTE_URL = ""
SYNC_STATE_FILE = "sync-state.json"
SYNC_LOCK_FILE = "sync.lock"
SYNC_BATCH_SIZE = 3
# Bounded repair window for legacy local timestamps mistakenly stored as UTC.
SYNC_FUTURE_CURSOR_REPLAY_MS = 24 * 60 * 60 * 1000
MEMORY_ID_RE = re.compile(r"^\*\*Memory ID:\*\*[ \t]*(\S+)[ \t]*(?:\r?\n)?", re.MULTILINE)


class SyncLockError(RuntimeError):
    """Raised when another sync process holds the store lock."""


@contextlib.contextmanager
def _sync_lock(store):
    root = store["root"]
    root.mkdir(parents=True, exist_ok=True)
    lock_path = root / SYNC_LOCK_FILE
    fh = open(lock_path, "a+b")
    try:
        fh.seek(0)
        if os.name == "nt":
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        fh.close()
        raise SyncLockError(f"Second Brain sync already in progress: {lock_path}") from exc

    try:
        yield lock_path
    finally:
        try:
            fh.seek(0)
            if os.name == "nt":
                msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        finally:
            fh.close()


def slugify(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:60] or "memory"


def _default_global_root():
    configured = os.environ.get("SECOND_BRAIN_GLOBAL_ROOT", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()

    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA", "").strip()
        if base:
            return (Path(base) / "SecondBrain").resolve()

    xdg = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg:
        return (Path(xdg).expanduser() / "second-brain").resolve()
    return (Path.home() / ".local" / "share" / "second-brain").resolve()


def _find_repo_root(start=None):
    current = Path(start or Path.cwd()).expanduser().resolve()
    if current.is_file():
        current = current.parent
    for candidate in (current, *current.parents):
        if (candidate / ".git").exists():
            return candidate
    return None


def _resolve_repo_root(repo_root=None):
    if repo_root:
        resolved = Path(repo_root).expanduser().resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise ValueError(f"repo root does not exist or is not a directory: {resolved}")
        return resolved
    return _find_repo_root()


def _store(scope, repo_root=None, global_root=None):
    if scope == "global":
        root = Path(global_root).expanduser().resolve() if global_root else _default_global_root()
        return {
            "scope": "global",
            "repo_root": None,
            "root": root,
            "brain_dir": root / "lessons",
            "index_file": root / "wiki-index.md",
            "label": "global",
        }

    if scope == "repo":
        repo = _resolve_repo_root(repo_root)
        if repo is None:
            raise ValueError("repo scope requires --repo-root or cwd inside a Git repository")
        return {
            "scope": "repo",
            "repo_root": repo,
            "root": repo,
            "brain_dir": repo / "docs" / "wiki" / "lessons",
            "index_file": repo / "docs" / "wiki-index.md",
            "label": f"repo:{repo.name}",
        }

    raise ValueError(f"unsupported scope: {scope}")


def _stores_for_read(scope="auto", repo_root=None, global_root=None):
    if scope == "global":
        return [_store("global", global_root=global_root)]
    if scope == "repo":
        return [_store("repo", repo_root=repo_root)]

    repo = _resolve_repo_root(repo_root) if repo_root else _find_repo_root()
    stores = []
    if repo is not None:
        stores.append(_store("repo", repo_root=repo))
    stores.append(_store("global", global_root=global_root))
    return stores


def _store_for_write(scope="auto", repo_root=None, global_root=None):
    if scope == "global":
        return _store("global", global_root=global_root)
    if scope == "repo":
        repo = _resolve_repo_root(repo_root) if repo_root else _find_repo_root()
        if repo is None:
            raise ValueError("scope='repo' requires an explicit git/wiki repo root")
        return _store("repo", repo_root=repo)

    if repo_root is not None:
        repo = _resolve_repo_root(repo_root)
        if repo is not None:
            return _store("repo", repo_root=repo)
    return _store("global", global_root=global_root)


def _unique_memory_path(brain_dir, topic, now):
    base = f"{now.strftime('%Y%m%d')}-{slugify(topic)}"
    candidate = brain_dir / f"{base}.md"
    if not candidate.exists():
        return candidate
    candidate = brain_dir / f"{base}-{now.strftime('%H%M%S')}.md"
    if not candidate.exists():
        return candidate
    counter = 2
    while True:
        candidate = brain_dir / f"{base}-{now.strftime('%H%M%S')}-{counter}.md"
        if not candidate.exists():
            return candidate
        counter += 1


def _update_index(store, filename, topic, entry_type, tags):
    index_file = store["index_file"]
    index_file.parent.mkdir(parents=True, exist_ok=True)
    rel_link = f"wiki/lessons/{filename}" if store.get("scope") == "repo" else f"lessons/{filename}"
    index_entry = (
        f"- [{topic}]({rel_link}) — {entry_type} — "
        f"{', '.join(f'#{tag}' for tag in tags)}\n"
    )

    if index_file.exists():
        content = index_file.read_text(encoding="utf-8")
        if "## Lessons" not in content:
            content += "\n\n## Lessons\n\n"
        content = content.replace("## Lessons\n", f"## Lessons\n{index_entry}", 1)
        index_file.write_text(content, encoding="utf-8")
    else:
        index_file.write_text(f"# Wiki Index\n\n## Lessons\n{index_entry}", encoding="utf-8")


def remember(
    topic,
    detail,
    tags=None,
    entry_type="lesson",
    related_files=None,
    scope="auto",
    repo_root=None,
    global_root=None,
):
    store = _store_for_write(scope, repo_root, global_root)
    brain_dir = store["brain_dir"]
    brain_dir.mkdir(parents=True, exist_ok=True)

    # Keep local calendar naming, but serialize an explicit UTC offset.
    now = datetime.now().astimezone()
    filepath = _unique_memory_path(brain_dir, topic, now)
    tags = tags or []
    related = related_files or []
    repo_line = str(store["repo_root"]) if store["repo_root"] else "(none)"
    memory_id_line = f"**Memory ID:** {uuid.uuid4()}\n" if store["scope"] == "global" else ""

    content = f"""# {entry_type.title()}: {topic}
**Date:** {now.isoformat()}
**Type:** {entry_type}
**Scope:** {store['scope']}
**Repo:** {repo_line}
{memory_id_line}**Tags:** {' '.join(f'#{tag}' for tag in tags)}

## Summary
{topic}

## Detail
{detail}

## Related Files
{chr(10).join(f'- `{item}`' for item in related) if related else '- (none)'}
"""

    filepath.write_text(content, encoding="utf-8")
    _update_index(store, filepath.name, topic, entry_type, tags)
    print(f"Saved [{store['label']}]: {filepath}")
    return filepath


def _memory_summary(content):
    for line in content.splitlines():
        if line.startswith("# "):
            return line[2:].strip()
    return ""


def _extract_tags(content):
    tags = []
    for line in content.splitlines():
        if line.startswith("**Tags:**"):
            tags.extend(re.findall(r"#([\w.:-]+)", line))
    return tags


def recall(query, limit=5, scope="auto", repo_root=None, global_root=None):
    query_words = {word for word in query.lower().split() if word}
    results = []
    stores = _stores_for_read(scope, repo_root, global_root)
    active_repo_tag = (
        next((s["label"].lower() for s in stores if s["scope"] == "repo"), None)
        if scope == "auto"
        else None
    )

    for priority, store in enumerate(stores):
        brain_dir = store["brain_dir"]
        if not brain_dir.exists():
            continue
        for file_path in sorted(brain_dir.glob("*.md"), reverse=True):
            try:
                content = file_path.read_text(encoding="utf-8")
                if active_repo_tag and store["scope"] == "global":
                    repo_tags = {
                        t.lower()
                        for t in _extract_tags(content)
                        if t.lower().startswith("repo:")
                    }
                    if repo_tags and active_repo_tag not in repo_tags:
                        continue
                content_lower = content.lower()
                score = sum(content_lower.count(word) for word in query_words if word in content_lower)
                if score <= 0:
                    continue
                results.append(
                    {
                        "file": file_path,
                        "summary": _memory_summary(content),
                        "score": score,
                        "date": file_path.stem[:8],
                        "label": store["label"],
                        "mtime": file_path.stat().st_mtime,
                        "priority": priority,
                    }
                )
            except Exception:
                pass

    results.sort(key=lambda item: (item["priority"], -item["score"], -item["mtime"]))
    results = results[:limit]

    if results:
        print(f"Found {len(results)} relevant memories for '{query}':\n")
        for index, item in enumerate(results, 1):
            print(
                f"  {index}. [{item['date']}] [{item['label']}] "
                f"{item['summary']} (score: {item['score']})"
            )
            print(f"     File: {item['file']}")
    else:
        print(f"No memories found for '{query}'")

    return results


def recent(limit=10, scope="auto", repo_root=None, global_root=None):
    candidates = []
    for store in _stores_for_read(scope, repo_root, global_root):
        brain_dir = store["brain_dir"]
        if not brain_dir.exists():
            continue
        try:
            with os.scandir(brain_dir) as entries:
                for entry in entries:
                    if not Path(entry.name).match("*.md"):
                        continue
                    try:
                        if not entry.is_file():
                            continue
                        mtime = entry.stat().st_mtime
                    except OSError:
                        continue
                    candidates.append((mtime, Path(entry.path), store["label"]))
        except OSError:
            continue

    candidates.sort(key=lambda item: item[0], reverse=True)
    items = []
    for mtime, file_path, label in candidates:
        if len(items) >= limit:
            break
        try:
            content = file_path.read_text(encoding="utf-8")
            entry_type = "unknown"
            for line in content.splitlines():
                if line.startswith("**Type:**"):
                    entry_type = line[len("**Type:**"):].strip()
                    break
            items.append(
                {
                    "file": file_path,
                    "summary": _memory_summary(content),
                    "entry_type": entry_type,
                    "date": file_path.stem[:8],
                    "label": label,
                    "mtime": mtime,
                }
            )
        except Exception:
            pass

    print(f"Recent {len(items)} memories:\n")
    for item in items:
        print(
            f"  [{item['date']}] [{item['label']}] "
            f"[{item['entry_type']}] {item['summary']}"
        )
    return items


def stats(scope="auto", repo_root=None, global_root=None):
    total_files = 0
    total_size = 0
    types = {}
    tags = {}
    by_scope = {}

    for store in _stores_for_read(scope, repo_root, global_root):
        brain_dir = store["brain_dir"]
        files = list(brain_dir.glob("*.md")) if brain_dir.exists() else []
        by_scope[store["label"]] = len(files)
        total_files += len(files)
        total_size += sum(file_path.stat().st_size for file_path in files)
        for file_path in files:
            try:
                content = file_path.read_text(encoding="utf-8")
                for line in content.splitlines():
                    if line.startswith("**Type:**"):
                        entry_type = line[len("**Type:**"):].strip()
                        types[entry_type] = types.get(entry_type, 0) + 1
                    elif line.startswith("**Tags:**"):
                        for tag in re.findall(r"#([\w.:-]+)", line):
                            tags[tag] = tags.get(tag, 0) + 1
            except Exception:
                pass

    print("Brain Statistics:")
    print(f"  Total memories: {total_files}")
    print(f"  Total size: {total_size / 1024:.1f} KB")
    print("  By scope:")
    for label, count in by_scope.items():
        print(f"    {label}: {count}")
    print("\n  By type:")
    for entry_type, count in sorted(types.items(), key=lambda item: -item[1]):
        print(f"    {entry_type}: {count}")
    print("\n  Top tags:")
    for tag, count in sorted(tags.items(), key=lambda item: -item[1])[:10]:
        print(f"    #{tag}: {count}")



def _parse_iso_ms(value, fallback_ms):
    if not value:
        return fallback_ms
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    except Exception:
        return fallback_ms


def _ensure_memory_id(file_path):
    content = file_path.read_text(encoding="utf-8")
    match = MEMORY_ID_RE.search(content)
    if match:
        return match.group(1), content

    memory_id = str(uuid.uuid4())
    lines = content.splitlines()
    insert_at = 1 if lines and lines[0].startswith("# ") else 0
    lines.insert(insert_at, f"**Memory ID:** {memory_id}")
    updated = "\n".join(lines)
    if content.endswith("\n"):
        updated += "\n"
    file_path.write_text(updated, encoding="utf-8")
    return memory_id, updated


def _canonical_memory_content(content):
    return MEMORY_ID_RE.sub("", content).replace("\n\n\n", "\n\n").strip() + "\n"


def _memory_record_from_file(file_path):
    memory_id, content = _ensure_memory_id(file_path)
    canonical = _canonical_memory_content(content)
    title = _memory_summary(content) or file_path.stem
    tags = []
    entry_type = "memory"
    date_text = None
    for line in content.splitlines():
        if line.startswith("**Tags:**"):
            tags = re.findall(r"#([\w.:-]+)", line)
        elif line.startswith("**Type:**"):
            entry_type = line[len("**Type:**"):].strip() or "memory"
        elif line.startswith("**Date:**"):
            date_text = line[len("**Date:**"):].strip()
    stat = file_path.stat()
    created_at = _parse_iso_ms(date_text, int(stat.st_mtime * 1000))
    updated_at = max(int(stat.st_mtime * 1000), created_at)
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return {
        "id": memory_id,
        "path": file_path,
        "title": title,
        "content": canonical,
        "tags": list(dict.fromkeys([*tags, f"type-{entry_type}"]))[:20],
        "source": "local-sync",
        "origin": "local",
        "created_at": created_at,
        "updated_at": updated_at,
        "hash": digest,
    }


def _load_sync_state(store):
    state_path = store["root"] / SYNC_STATE_FILE
    if not state_path.exists():
        return {
            "version": 1,
            "after_ms": 0,
            "after_id": "",
            "records": {},
        }
    try:
        raw = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("sync state must be an object")
        raw.setdefault("version", 1)
        raw.setdefault("after_ms", 0)
        raw.setdefault("after_id", "")
        raw.setdefault("records", {})
        return raw
    except Exception:
        backup = state_path.with_suffix(f".corrupt-{int(time.time())}.json")
        shutil.copy2(state_path, backup)
        return {
            "version": 1,
            "after_ms": 0,
            "after_id": "",
            "records": {},
        }


def _serialize_sync_state(state):
    return json.dumps(state, ensure_ascii=False, indent=2)


def _save_sync_state(store, state, previous_snapshot=None):
    serialized = _serialize_sync_state(state)
    if previous_snapshot is not None and serialized == previous_snapshot:
        return serialized
    root = store["root"]
    root.mkdir(parents=True, exist_ok=True)
    state_path = root / SYNC_STATE_FILE
    temp_path = state_path.with_name(f"{state_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        temp_path.write_text(serialized, encoding="utf-8")
        os.replace(temp_path, state_path)
    finally:
        temp_path.unlink(missing_ok=True)
    return serialized


def _remote_request(method, path, token, base_url=None, payload=None, query=None, timeout=30):
    base = (base_url or os.environ.get("SECOND_BRAIN_REMOTE_URL") or DEFAULT_REMOTE_URL).strip().rstrip("/")
    if not base:
        raise ValueError("SECOND_BRAIN_REMOTE_URL or --remote-url is required for remote sync.")
    url = f"{base}{path}"
    if query:
        url += "?" + urllib_parse.urlencode(query)
    data = None
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "User-Agent": "SecondBrainSync/2.1",
    }
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib_request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib_request.urlopen(req, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib_error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"remote Second Brain HTTP {exc.code}: {detail[:500]}") from exc
    except urllib_error.URLError as exc:
        raise RuntimeError(f"remote Second Brain unavailable: {exc.reason}") from exc


def _render_remote_memory(record):
    content = str(record.get("content") or "").strip()
    memory_id = str(record["id"])
    if content.startswith("# ") and "**Type:**" in content:
        if not MEMORY_ID_RE.search(content):
            lines = content.splitlines()
            lines.insert(1, f"**Memory ID:** {memory_id}")
            content = "\n".join(lines)
        return content.rstrip() + "\n"

    created_ms = int(record.get("created_at") or record.get("updated_at") or int(time.time() * 1000))
    created = datetime.fromtimestamp(created_ms / 1000, tz=timezone.utc).isoformat()
    tags = [str(tag) for tag in record.get("tags") or []]
    source = str(record.get("source") or record.get("origin") or "cloud")
    summary_line = next((line.strip() for line in content.splitlines() if line.strip()), "Cloud memory")
    topic = summary_line[:160]
    return f"""# Memory: {topic}
**Date:** {created}
**Type:** memory
**Scope:** global
**Repo:** (none)
**Memory ID:** {memory_id}
**Source:** {source}
**Tags:** {' '.join(f'#{tag}' for tag in tags)}

## Summary
{topic}

## Detail
{content}

## Related Files
- (none)
"""


def _remote_record_hash(record):
    rendered = _render_remote_memory(record)
    canonical = _canonical_memory_content(rendered)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _write_remote_record(store, record, existing_path=None):
    content = _render_remote_memory(record)
    if existing_path:
        path = existing_path
    else:
        created_ms = int(record.get("created_at") or record.get("updated_at") or int(time.time() * 1000))
        created = datetime.fromtimestamp(created_ms / 1000)
        topic = _memory_summary(content) or "cloud-memory"
        base = f"{created.strftime('%Y%m%d')}-cloud-{slugify(topic)}"
        path = store["brain_dir"] / f"{base}.md"
        counter = 2
        while path.exists():
            path = store["brain_dir"] / f"{base}-{counter}.md"
            counter += 1

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    updated_ms = int(record.get("updated_at") or int(time.time() * 1000))
    os.utime(path, (updated_ms / 1000, updated_ms / 1000))
    return path


def _trash_local_memory(store, local):
    trash = store["root"] / "sync-trash"
    trash.mkdir(parents=True, exist_ok=True)
    destination = trash / f"{int(time.time())}-{local['path'].name}"
    shutil.move(str(local["path"]), destination)


def _scan_global_records(store):
    records = {}
    if not store["brain_dir"].exists():
        return records
    for file_path in sorted(store["brain_dir"].glob("*.md")):
        try:
            record = _memory_record_from_file(file_path)
            records[record["id"]] = record
        except Exception as exc:
            print(f"Warning: skipped malformed memory {file_path}: {exc}", file=sys.stderr)
    return records


def sync_global(
    pull=True,
    push=True,
    global_root=None,
    remote_url=None,
    token=None,
    limit=100,
):
    store = _store("global", global_root=global_root)
    token = token or os.environ.get("SECOND_BRAIN_TOKEN", "").strip()
    if not token:
        raise ValueError("SECOND_BRAIN_TOKEN is required for cloud sync")

    summary = {
        "pulled": 0,
        "pushed": 0,
        "deleted_local": 0,
        "conflicts_local_wins": 0,
        "stale_pushes": 0,
    }

    with _sync_lock(store):
        store["brain_dir"].mkdir(parents=True, exist_ok=True)
        state_path = store["root"] / SYNC_STATE_FILE
        try:
            raw_disk_state = state_path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            raw_disk_state = None
        state = _load_sync_state(store)
        persisted_snapshot = (
            raw_disk_state
            if raw_disk_state is not None and raw_disk_state == _serialize_sync_state(state)
            else None
        )
        state_records = state.setdefault("records", {})
        local_records = None

        if pull:
            # The remote feed uses client-supplied wall-clock timestamps. A legacy
            # timezone error can put a future timestamp in the feed and strand its
            # cursor ahead of genuine cloud writes. Separate page traversal from
            # the persisted cursor so future rows never poison the next pull.
            pull_started_ms = int(time.time() * 1000)
            migrating_legacy_cursor = not bool(state.get("timezone_cursor_migrated"))
            after_ms = int(state.get("after_ms") or 0)
            after_id = str(state.get("after_id") or "")
            if after_ms > pull_started_ms or (migrating_legacy_cursor and after_ms > 0):
                state_path = store["root"] / SYNC_STATE_FILE
                if state_path.exists():
                    backup = state_path.with_name(f"{state_path.name}.future-cursor-{uuid.uuid4().hex}.bak")
                    shutil.copy2(state_path, backup)
                anchor_ms = min(after_ms, pull_started_ms)
                after_ms = max(0, anchor_ms - SYNC_FUTURE_CURSOR_REPLAY_MS)
                after_id = ""
                if int(state.get("after_ms") or 0) > pull_started_ms:
                    print("Warning: future sync cursor detected; replaying last 24 hours with existing per-record conflict checks.", file=sys.stderr)
            while True:
                response = _remote_request(
                    "GET",
                    "/sync/changes",
                    token,
                    base_url=remote_url,
                    query={
                        "after_ms": after_ms,
                        "after_id": after_id,
                        "limit": max(1, min(int(limit), 500)),
                    },
                )
                records = response.get("records") or []
                if not isinstance(records, list):
                    raise RuntimeError("remote sync response records must be an array")

                for remote in records:
                    if not isinstance(remote, dict) or not remote.get("id"):
                        continue
                    if local_records is None:
                        local_records = _scan_global_records(store)
                    memory_id = str(remote["id"])
                    remote_updated = int(remote.get("updated_at") or 0)
                    previous = state_records.get(memory_id) or {}
                    previous_remote_updated = int(previous.get("remote_updated_at") or 0)
                    local = local_records.get(memory_id)
                    local_hash = local.get("hash") if local else None
                    previous_hash = previous.get("hash")

                    # Crash-safe bootstrap: if a prior pull wrote the file but the process
                    # exited before persisting sync-state, adopt the matching remote record
                    # instead of treating it as a local conflict and pushing it back.
                    if local is not None and previous_hash is None and remote.get("deleted_at") is None:
                        if local_hash == _remote_record_hash(remote):
                            state_records[memory_id] = {
                                "path": str(local["path"]),
                                "hash": local_hash,
                                "remote_updated_at": remote_updated,
                                "deleted": False,
                            }
                            continue

                    local_changed = local is not None and (previous_hash is None or local_hash != previous_hash)
                    remote_changed = remote_updated > previous_remote_updated

                    if remote.get("deleted_at") is not None:
                        tombstone_is_new = remote_changed or (not previous.get("deleted"))
                        if local is not None and not local_changed:
                            _trash_local_memory(store, local)
                            local_records.pop(memory_id, None)
                            summary["deleted_local"] += 1
                        elif local is not None and tombstone_is_new and local_changed:
                            summary["conflicts_local_wins"] += 1
                        state_records[memory_id] = {
                            **previous,
                            "remote_updated_at": max(remote_updated, previous_remote_updated),
                            "deleted": True,
                        }
                        continue

                    if local is None:
                        path = _write_remote_record(store, remote)
                        pulled = _memory_record_from_file(path)
                        local_records[memory_id] = pulled
                        state_records[memory_id] = {
                            "path": str(path),
                            "hash": pulled["hash"],
                            "remote_updated_at": remote_updated,
                            "deleted": False,
                        }
                        summary["pulled"] += 1
                    elif remote_changed and not local_changed:
                        path = _write_remote_record(store, remote, existing_path=local["path"])
                        pulled = _memory_record_from_file(path)
                        local_records[memory_id] = pulled
                        state_records[memory_id] = {
                            "path": str(path),
                            "hash": pulled["hash"],
                            "remote_updated_at": remote_updated,
                            "deleted": False,
                        }
                        summary["pulled"] += 1
                    elif remote_changed and local_changed:
                        state_records[memory_id] = {
                            **previous,
                            "remote_updated_at": remote_updated,
                            "deleted": False,
                        }
                        summary["conflicts_local_wins"] += 1

                after_ms = int(response.get("next_after_ms") or after_ms)
                after_id = str(response.get("next_after_id") or after_id)
                if after_ms > pull_started_ms:
                    # Revisit future rows on later pulls; per-record metadata
                    # makes their replay idempotent. Never advance past real time.
                    state["after_ms"] = pull_started_ms
                    state["after_id"] = ""
                else:
                    state["after_ms"] = after_ms
                    state["after_id"] = after_id
                if not response.get("has_more"):
                    state["timezone_cursor_migrated"] = True
                    persisted_snapshot = _save_sync_state(store, state, previous_snapshot=persisted_snapshot)
                    break
                persisted_snapshot = _save_sync_state(store, state, previous_snapshot=persisted_snapshot)

        # Persist pull progress before any networked push so an interrupted sync is
        # resumable without duplicating the cloud history locally.
        persisted_snapshot = _save_sync_state(store, state, previous_snapshot=persisted_snapshot)

        if push:
            local_records = _scan_global_records(store)
            pending = []
            now_ms = int(time.time() * 1000)
            for memory_id, local in local_records.items():
                previous = state_records.get(memory_id) or {}
                if local["hash"] == previous.get("hash"):
                    if previous.get("deleted"):
                        _trash_local_memory(store, local)
                        summary["deleted_local"] += 1
                    continue
                remote_updated = int(previous.get("remote_updated_at") or 0)
                updated_at = max(int(local["updated_at"]), remote_updated + 1, now_ms if remote_updated else 0)
                pending.append({
                    "id": memory_id,
                    "content": local["content"],
                    "tags": local["tags"],
                    "source": local["source"],
                    "origin": "local",
                    "created_at": int(local["created_at"]),
                    "updated_at": updated_at,
                    "_local_hash": local["hash"],
                    "_path": str(local["path"]),
                })

            for start in range(0, len(pending), SYNC_BATCH_SIZE):
                batch = pending[start:start + SYNC_BATCH_SIZE]
                wire_records = [
                    {key: value for key, value in item.items() if not key.startswith("_")}
                    for item in batch
                ]
                response = _remote_request(
                    "POST",
                    "/sync/upsert",
                    token,
                    base_url=remote_url,
                    payload={"records": wire_records},
                    timeout=60,
                )
                outcomes = response.get("outcomes") or []
                by_id = {
                    str(outcome.get("id")): outcome
                    for outcome in outcomes
                    if isinstance(outcome, dict) and outcome.get("id")
                }
                for item in batch:
                    outcome = by_id.get(item["id"], {})
                    status = outcome.get("status")
                    if status == "stale":
                        state_records.setdefault(item["id"], {})["remote_updated_at"] = int(
                            outcome.get("remote_updated_at") or 0
                        )
                        summary["stale_pushes"] += 1
                        continue
                    if status not in {"inserted", "updated", "unchanged"}:
                        raise RuntimeError(f"unexpected sync outcome for {item['id']}: {outcome}")
                    remote_updated_at = int(outcome.get("remote_updated_at") or item["updated_at"])
                    state_records[item["id"]] = {
                        "path": item["_path"],
                        "hash": item["_local_hash"],
                        "remote_updated_at": remote_updated_at,
                        "deleted": False,
                    }
                    summary["pushed"] += 1

        persisted_snapshot = _save_sync_state(store, state, previous_snapshot=persisted_snapshot)
        print(
            "Sync complete: "
            f"pulled={summary['pulled']} "
            f"pushed={summary['pushed']} "
            f"deleted_local={summary['deleted_local']} "
            f"conflicts_local_wins={summary['conflicts_local_wins']} "
            f"stale_pushes={summary['stale_pushes']}"
        )
        return summary


def _add_scope_args(parser):
    parser.add_argument("--scope", choices=VALID_SCOPES, default="auto")
    parser.add_argument("--repo-root", default=None)
    parser.add_argument("--global-root", default=None)


def main():
    parser = argparse.ArgumentParser(description="Local Second Brain")
    subparsers = parser.add_subparsers(dest="command")

    p_remember = subparsers.add_parser("remember")
    p_remember.add_argument("topic", help="What to remember")
    p_remember.add_argument("detail", help="Details/explanation")
    p_remember.add_argument("--tags", nargs="*", default=[], help="Tags")
    p_remember.add_argument("--type", default="lesson", help="lesson|decision|incident|pattern|preference")
    p_remember.add_argument("--files", nargs="*", default=[], help="Related files")
    _add_scope_args(p_remember)

    p_recall = subparsers.add_parser("recall")
    p_recall.add_argument("query", help="Search query")
    p_recall.add_argument("--limit", type=int, default=5, help="Max results")
    _add_scope_args(p_recall)

    p_recent = subparsers.add_parser("recent")
    p_recent.add_argument("--limit", type=int, default=10, help="Max results")
    _add_scope_args(p_recent)

    p_stats = subparsers.add_parser("stats")
    _add_scope_args(p_stats)

    p_sync = subparsers.add_parser("sync")
    p_sync.add_argument("--pull-only", action="store_true", help="Only pull cloud changes into local global memory")
    p_sync.add_argument("--push-only", action="store_true", help="Only push local global memory to cloud")
    p_sync.add_argument("--remote-url", default=None, help="Cloud Second Brain base URL")
    p_sync.add_argument("--limit", type=int, default=100, help="Remote page size (1-500)")
    p_sync.add_argument("--global-root", default=None)

    p_global_root = subparsers.add_parser("global-root", help="Print resolved global brain root")
    p_global_root.add_argument("--global-root", default=None)

    args = parser.parse_args()

    try:
        if args.command == "remember":
            remember(
                args.topic,
                args.detail,
                args.tags,
                args.type,
                args.files,
                args.scope,
                args.repo_root,
                args.global_root,
            )
        elif args.command == "recall":
            recall(args.query, args.limit, args.scope, args.repo_root, args.global_root)
        elif args.command == "recent":
            recent(args.limit, args.scope, args.repo_root, args.global_root)
        elif args.command == "stats":
            stats(args.scope, args.repo_root, args.global_root)
        elif args.command == "sync":
            if args.pull_only and args.push_only:
                raise ValueError("--pull-only and --push-only cannot be used together")
            sync_global(
                pull=not args.push_only,
                push=not args.pull_only,
                global_root=args.global_root,
                remote_url=args.remote_url,
                limit=args.limit,
            )
        elif args.command == "global-root":
            print(_store("global", global_root=args.global_root)["root"])
        else:
            parser.print_help()
    except SyncLockError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(3)
    except ValueError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(2)


if __name__ == "__main__":
    main()
