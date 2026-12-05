/**
 * Pure Python 3.6+ stdlib read-only remote inspection agent.
 * Piped over `ssh -T <alias> "python3 - <cmd> <b64-json>"` so zero permanent
 * files or pip dependencies are required on the remote Linux host for Scheme A.
 */
export const REMOTE_AGENT_PY = String.raw`# -*- coding: utf-8 -*-
import base64
import calendar
import datetime
import json
import os
import re
import shutil
import socket
import sqlite3
import stat as stat_mod
import subprocess
import sys
import tempfile
import urllib.parse

HOME = os.path.expanduser("~")
AGY_APP = os.path.join(HOME, ".gemini", "antigravity")
AGY_CFG = os.path.join(HOME, ".gemini", "config")
CODEX_DIR = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")
GENERAL_KEY = "__general__"


def ro_query(db_path, sql, params=()):
    if not db_path or not os.path.isfile(db_path):
        return []
    try:
        norm = db_path.replace("\\", "/")
        if len(norm) >= 2 and norm[1] == ":" and not norm.startswith("/"):
            norm = "/" + norm
        uri = "file:" + norm.replace("%", "%25").replace("?", "%3F").replace("#", "%23") + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        conn.text_factory = lambda b: b.decode("utf-8", "replace")
        conn.row_factory = sqlite3.Row
        cur = conn.execute(sql, params)
        rows = [dict(r) for r in cur.fetchall()]
        conn.close()
        return rows
    except Exception:
        return []


def uri_to_path(uri):
    if not uri or not isinstance(uri, str):
        return ""
    s = uri.strip()
    if s.lower().startswith("file://"):
        parsed = urllib.parse.urlparse(s)
        p = urllib.parse.unquote(parsed.path or "")
    else:
        p = s
    p = p.strip()
    if p.startswith("/"):
        p = os.path.normpath(p)
        if len(p) > 1 and p.endswith("/"):
            p = p.rstrip("/")
    return p


def _normalize_epoch_num(n):
    if n <= 0:
        return 0
    if n >= 1e17:
        return int(n // 1000000)
    if n >= 1e14:
        return int(n // 1000)
    return int(n * 1000) if n < 1e12 else int(n)


def safe_time_ms(val):
    if val is None or val == "":
        return 0
    if isinstance(val, (int, float)):
        return _normalize_epoch_num(val)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return 0
        if re.match(r"^\d+(\.\d+)?$", s):
            try:
                return _normalize_epoch_num(float(s))
            except Exception:
                return 0
        m = re.match(
            r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?(?:\s+[A-Za-z0-9/_+.-]+)*(?:\s+m=[+-]?\d+(?:\.\d+)?)?$",
            s,
        )
        if m:
            try:
                yr, mo, dy, hr, mi, sc = [int(m.group(i)) for i in range(1, 7)]
                frac = m.group(7) or "0"
                ms = int((frac + "000")[:3])
                tz = m.group(8) or "Z"
                dt = datetime.datetime(yr, mo, dy, hr, mi, sc)
                ts = calendar.timegm(dt.timetuple())
                if tz and tz != "Z":
                    sign = 1 if tz[0] == "+" else -1
                    tz_clean = tz[1:].replace(":", "")
                    off_h = int(tz_clean[:2])
                    off_m = int(tz_clean[2:4]) if len(tz_clean) >= 4 else 0
                    ts -= sign * (off_h * 3600 + off_m * 60)
                return ts * 1000 + ms
            except Exception:
                return 0
    return 0


def unescape_pbtxt(raw):
    out = bytearray()
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt in "01234567":
                m = re.match(r"[0-7]{1,3}", raw[i + 1 : i + 4])
                oct_s = m.group(0)
                out.append(int(oct_s, 8))
                i += 1 + len(oct_s)
                continue
            i += 2
            esc = {"n": b"\n", "r": b"\r", "t": b"\t", '"': b'"', "'": b"'", "\\": b"\\"}
            out.extend(esc.get(nxt, nxt.encode("utf-8")))
        else:
            out.extend(ch.encode("utf-8"))
            i += 1
    return out.decode("utf-8", errors="replace")


def is_safe_thread_id(cid):
    return isinstance(cid, str) and bool(re.match(r"^[A-Za-z0-9._-]+$", cid)) and (".." not in cid)


def read_annotation_title(cid):
    if not is_safe_thread_id(cid):
        return ""
    p = os.path.join(AGY_APP, "annotations", cid + ".pbtxt")
    if not os.path.isfile(p):
        return ""
    try:
        with open(p, "r", encoding="utf-8", errors="replace") as f:
            txt = f.read()
        m = re.search(r'\btitle\s*:\s*"((?:[^"\\]|\\.)*)"', txt)
        return unescape_pbtxt(m.group(1)).strip() if m else ""
    except Exception:
        return ""


def clean_agy_user(raw):
    if isinstance(raw, list):
        parts = []
        for b in raw:
            if isinstance(b, str):
                parts.append(b)
            elif isinstance(b, dict) and isinstance(b.get("text"), str):
                parts.append(b["text"])
        raw = "\n".join(parts)
    if not raw or not isinstance(raw, str):
        return ""
    trimmed = raw.strip()
    if trimmed.startswith("The following is a <SYSTEM_MESSAGE>"):
        return ""
    if re.match(r"^<SYSTEM_MESSAGE>[\s\S]*</SYSTEM_MESSAGE>$", trimmed):
        return ""
    req_matches = [m.strip() for m in re.findall(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", raw) if m.strip()]
    text = "\n\n".join(req_matches) if req_matches else raw
    for tag in ("ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE", "EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE"):
        text = re.sub(r"<" + tag + r">[\s\S]*?</" + tag + r">", "", text)
    text = re.sub(r"</?USER_REQUEST>", "", text)
    return text.strip()


def clean_codex_user(text):
    if not text or not isinstance(text, str):
        return ""
    s = text.strip()
    if not s:
        return ""
    if (
        s.startswith("The following is the Codex agent history added since your last approval assessment")
        or ">>> TRANSCRIPT DELTA START" in s
        or ">>> SENDER USER MESSAGES START" in s
    ):
        return ""

    def repl_qa(match):
        inner = match.group(1)
        try:
            arr = json.loads(inner)
            if isinstance(arr, list):
                parts = []
                for item in arr:
                    q = item.get("question") if isinstance(item, dict) else ""
                    a = item.get("answer") if isinstance(item, dict) else ""
                    line = (("> 问题：" + str(q) + "\n") if q else "") + str(a or "")
                    if line.strip():
                        parts.append(line.strip())
                return "\n\n".join(parts)
        except Exception:
            pass
        return inner.strip()

    s = re.sub(
        r"<send_user_message_question_reply>\s*([\s\S]*?)\s*</send_user_message_question_reply>",
        repl_qa,
        s,
    )
    if re.search(r"<INSTRUCTIONS\b", s, flags=re.IGNORECASE):
        s = re.sub(r"^\s*#\s*AGENTS\.md instructions for [^\r\n]*\r?\n*", "", s, flags=re.IGNORECASE)
    block_tags = (
        "environment_context", "app-context", "INSTRUCTIONS", "user_instructions",
        "permissions", "collaboration_mode", "turn_aborted",
        "skills_instructions", "system-reminder", "attached_files", "ide_context",
    )
    for tag in block_tags:
        s = re.sub(r"<" + tag + r"\b[^>]*>[\s\S]*?</" + tag + r"(?:\s+[^>]*)?>", "", s, flags=re.IGNORECASE)
    s = re.sub(u"\ue200[^\ue201]*\ue201", "", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def clean_codex_agent(text):
    if not text or not isinstance(text, str):
        return ""
    s = re.sub(u"\ue200[^\ue201]*\ue201", "", text)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def normalize_codex_phase(phase):
    p = str(phase or "").strip().lower()
    if p == "commentary":
        return "commentary"
    if p == "plan":
        return "plan"
    return "final"


def filter_canonical_turns(canonical_turns, include_commentary):
    if include_commentary:
        return canonical_turns
    visible = []
    carried_tools = {}
    for turn in canonical_turns:
        if turn.get("role") == "user":
            carried_tools = {}
            visible.append(turn)
        elif turn.get("phase") == "commentary":
            for tl in turn.get("toolsUsed") or []:
                nm = tl.get("name") or "tool"
                carried_tools[nm] = carried_tools.get(nm, 0) + int(tl.get("count") or 1)
        elif carried_tools:
            merged = dict(carried_tools)
            for tl in turn.get("toolsUsed") or []:
                nm = tl.get("name") or "tool"
                merged[nm] = merged.get(nm, 0) + int(tl.get("count") or 1)
            carried_tools = {}
            copy_t = dict(turn)
            copy_t["toolsUsed"] = [{"name": k, "count": v} for k, v in merged.items()]
            visible.append(copy_t)
        else:
            visible.append(turn)
    return visible


def is_quick_chat(p):
    if not p:
        return True
    return bool(re.search(r"/documents/codex/\d{4}-\d{2}-\d{2}(/|$)", p.lower()))


def is_path_inside(child, root):
    if not child or not root:
        return False
    if child == root:
        return True
    prefix = root if root.endswith("/") else root + "/"
    return child.startswith(prefix)


def basename_pretty(p):
    if not p:
        return ""
    parts = [x for x in p.rstrip("/").split("/") if x]
    return parts[-1] if parts else p


def read_agy_projects():
    pdir = os.path.join(AGY_CFG, "projects")
    out = []
    if not os.path.isdir(pdir):
        return out
    for fname in os.listdir(pdir):
        if not fname.endswith(".json"):
            continue
        try:
            with open(os.path.join(pdir, fname), "r", encoding="utf-8", errors="replace") as f:
                data = json.load(f)
            roots = []
            for r in (data.get("projectResources") or {}).get("resources") or []:
                uri = r.get("folderUri") if isinstance(r, dict) else ""
                lp = uri_to_path(uri)
                if lp:
                    roots.append(lp)
            out.append({
                "source": "agy",
                "id": data.get("id") or fname[:-5],
                "name": data.get("name") or "",
                "roots": roots,
                "isSidecar": bool(data.get("sidecar")),
            })
        except Exception:
            pass
    return out


def is_truthy(val):
    if isinstance(val, str):
        return val.strip().lower() in ("1", "true", "yes")
    return bool(val)


def read_agy_threads(include_archived=False, include_subagents=False):
    db_path = os.path.join(AGY_APP, "conversation_summaries.db")
    projs = read_agy_projects()
    by_id = {p["id"]: p for p in projs}
    rows = ro_query(
        db_path,
        """SELECT conversation_id, title, preview, step_count, last_modified_time,
                  workspace_uris, project_id, parent_conversation_id, nesting_depth,
                  killed, last_user_input_time
           FROM conversation_summaries
           ORDER BY last_modified_time DESC""",
    )
    threads = []
    for r in rows:
        is_sub = bool(r.get("parent_conversation_id")) or int(r.get("nesting_depth") or 0) > 0
        if is_sub and not include_subagents:
            continue
        is_killed = is_truthy(r.get("killed"))
        if is_killed and not include_archived:
            continue
        ws_paths = []
        raw_ws = r.get("workspace_uris") or ""
        if raw_ws:
            try:
                arr = json.loads(raw_ws)
                if isinstance(arr, list):
                    ws_paths = [uri_to_path(u) for u in arr if uri_to_path(u)]
            except Exception:
                single = uri_to_path(raw_ws)
                if single:
                    ws_paths = [single]
        proj = by_id.get(r.get("project_id") or "")
        if not ws_paths and proj and proj.get("roots"):
            ws_paths = list(proj["roots"])
        cid = r["conversation_id"]
        title = (r.get("title") or "").strip() or read_annotation_title(cid)
        preview_clean = re.sub(r"\s+", " ", clean_agy_user(r.get("preview") or "")).strip()
        if len(preview_clean) > 140:
            preview_clean = preview_clean[:140] + u"\u2026"
        if not title:
            title = (preview_clean[:60] + u"\u2026") if len(preview_clean) > 60 else (preview_clean or ("AGY " + cid[:8]))
        upd = safe_time_ms(r.get("last_modified_time")) or safe_time_ms(r.get("last_user_input_time"))
        t_full = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript_full.jsonl")
        t_cmp = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript.jsonl")
        threads.append({
            "source": "agy",
            "id": cid,
            "title": title,
            "preview": preview_clean,
            "memorySummary": "",
            "projectPath": ws_paths[0] if ws_paths else "",
            "sourceProjectName": proj["name"] if proj else "",
            "updatedAt": upd,
            "createdAt": safe_time_ms(r.get("last_user_input_time")) or upd,
            "archived": is_killed,
            "isSubagent": is_sub,
            "hasTranscript": os.path.isfile(t_full) or os.path.isfile(t_cmp),
        })
    return projs, threads


def read_codex_data(include_archived=False, include_subagents=False):
    db_path = os.path.join(CODEX_DIR, "state_5.sqlite")
    projs = []
    if os.path.isfile(db_path):
        p_rows = ro_query(db_path, "SELECT id, name FROM projects ORDER BY position ASC")
        r_rows = ro_query(db_path, "SELECT project_id, path FROM project_roots ORDER BY position ASC")
        roots_by = {}
        for r in r_rows:
            p = uri_to_path(r.get("path") or "")
            if p:
                roots_by.setdefault(r["project_id"], []).append(p)
        for p in p_rows:
            projs.append({"source": "codex", "id": p["id"], "name": p.get("name") or "", "roots": roots_by.get(p["id"], [])})

    mem_map = {}
    mem_db = os.path.join(CODEX_DIR, "memories_1.sqlite")
    for mr in ro_query(mem_db, "SELECT thread_id, rollout_summary FROM stage1_outputs"):
        if mr.get("thread_id") and mr.get("rollout_summary"):
            mem_map[mr["thread_id"]] = str(mr["rollout_summary"]).strip()

    rows = ro_query(
        db_path,
        """SELECT id, rollout_path, created_at, updated_at, source, cwd, title, tokens_used, archived
           FROM threads ORDER BY updated_at DESC""",
    )
    threads = []
    for r in rows:
        src = str(r.get("source") or "").strip()
        is_sub = src.startswith('{"subagent"') or '"subagent"' in src
        if is_sub and not include_subagents:
            continue
        if int(r.get("archived") or 0) and not include_archived:
            continue
        cwd = uri_to_path(r.get("cwd") or "")
        rpath = uri_to_path(r.get("rollout_path") or "")
        raw_t = re.sub(r"\s+", " ", clean_codex_user(r.get("title") or "")).strip()
        title = (raw_t[:90] + u"\u2026") if len(raw_t) > 90 else (raw_t or ("Codex " + r["id"][:8]))
        mem = mem_map.get(r["id"], "")
        prev_src = mem or raw_t
        preview = (prev_src[:160] + u"\u2026") if len(prev_src) > 160 else prev_src
        threads.append({
            "source": "codex",
            "id": r["id"],
            "title": title,
            "preview": preview,
            "memorySummary": mem,
            "projectPath": cwd,
            "sourceProjectName": "",
            "rolloutPath": rpath,
            "updatedAt": safe_time_ms(r.get("updated_at")),
            "createdAt": safe_time_ms(r.get("created_at")),
            "archived": bool(r.get("archived")),
            "isSubagent": is_sub,
            "hasTranscript": bool(rpath and (os.path.isfile(rpath) or (not rpath.lower().endswith(".zst") and os.path.isfile(rpath + ".zst")))),
        })
    return projs, threads


def build_index(args):
    inc_arch = bool(args.get("includeArchived"))
    inc_sub = bool(args.get("includeSubagents"))
    src_filter = args.get("source") or "all"
    label_hints = args.get("projectLabelHints") or {}

    agy_projs, agy_threads = read_agy_threads(inc_arch, inc_sub) if src_filter in ("all", "agy") else ([], [])
    codex_projs, codex_threads = read_codex_data(inc_arch, inc_sub) if src_filter in ("all", "codex") else ([], [])

    proj_map = {}

    def upsert(root, name, source):
        norm = uri_to_path(root)
        if not norm:
            return None
        entry = proj_map.get(norm)
        hinted = label_hints.get(norm) or ""
        display_name = hinted or name or basename_pretty(norm)
        if not entry:
            entry = {
                "key": norm,
                "name": display_name,
                "aliases": [],
                "path": norm,
                "sources": [],
                "agyCount": 0,
                "codexCount": 0,
                "totalCount": 0,
                "latestUpdatedAt": 0,
            }
            proj_map[norm] = entry
        else:
            if hinted and hinted != entry["name"]:
                if entry["name"] not in entry["aliases"]:
                    entry["aliases"].append(entry["name"])
                entry["name"] = hinted
            elif name and name != entry["name"] and name not in entry["aliases"]:
                entry["aliases"].append(name)
        if source and source not in entry["sources"]:
            entry["sources"].append(source)
        return entry

    for hp, hlabel in label_hints.items():
        upsert(hp, hlabel, "codex")
    for p in agy_projs:
        if p.get("isSidecar"):
            continue
        for r in p.get("roots") or []:
            upsert(r, p.get("name"), "agy")
    for p in codex_projs:
        for r in p.get("roots") or []:
            upsert(r, p.get("name"), "codex")

    general = {
        "key": GENERAL_KEY,
        "name": "未归属项目 / 临时对话",
        "aliases": ["outside-of-project", "General"],
        "path": "",
        "sources": [],
        "agyCount": 0,
        "codexCount": 0,
        "totalCount": 0,
        "latestUpdatedAt": 0,
    }

    # Only registered projects participate in containment matching; ad-hoc cwds match by exact key only
    registered_roots = sorted(proj_map.values(), key=lambda x: len(x["key"]), reverse=True)
    out_threads = []
    for t in agy_threads + codex_threads:
        cp = t.get("projectPath") or ""
        if not cp or (t["source"] == "codex" and is_quick_chat(cp)):
            proj = general
        else:
            proj = None
            for cand in registered_roots:
                if is_path_inside(cp, cand["path"]):
                    proj = cand
                    break
            if not proj:
                norm_cp = uri_to_path(cp)
                proj = proj_map.get(norm_cp) or upsert(cp, t.get("sourceProjectName") or basename_pretty(cp), t["source"]) or general

        if t["source"] == "agy":
            proj["agyCount"] += 1
        else:
            proj["codexCount"] += 1
        proj["totalCount"] += 1
        if t["source"] not in proj["sources"]:
            proj["sources"].append(t["source"])
        if t["updatedAt"] > proj["latestUpdatedAt"]:
            proj["latestUpdatedAt"] = t["updatedAt"]

        out_threads.append({
            "source": t["source"],
            "id": t["id"],
            "title": t["title"],
            "preview": t.get("preview") or "",
            "memorySummary": t.get("memorySummary") or "",
            "projectKey": proj["key"],
            "projectName": proj["name"],
            "projectPath": proj["path"] or cp,
            "threadCwd": cp,
            "updatedAt": t["updatedAt"],
            "createdAt": t["createdAt"],
            "archived": t["archived"],
            "hasTranscript": t["hasTranscript"],
        })

    out_threads.sort(key=lambda x: x["updatedAt"] or 0, reverse=True)
    projects = [p for p in proj_map.values() if p["totalCount"] > 0]
    projects.sort(key=lambda x: x["latestUpdatedAt"] or 0, reverse=True)
    for p in projects:
        p["isShared"] = p["agyCount"] > 0 and p["codexCount"] > 0
    if general["totalCount"] > 0:
        general["isShared"] = general["agyCount"] > 0 and general["codexCount"] > 0
        projects.append(general)

    raw_limit = args.get("limit")
    if raw_limit is None:
        limit = 200
    else:
        limit = int(raw_limit)
    return {
        "projects": projects,
        "threads": out_threads if limit <= 0 else out_threads[:limit],
        "stats": {
            "totalProjects": len(projects),
            "sharedProjects": len([p for p in projects if p["key"] != GENERAL_KEY and p["isShared"]]),
            "totalThreads": len(out_threads),
            "agyThreads": len(agy_threads),
            "codexThreads": len(codex_threads),
        },
    }


def read_agy_turns(cid, include_commentary=False):
    if not is_safe_thread_id(cid):
        return []
    full = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript_full.jsonl")
    comp = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript.jsonl")
    chosen = full if os.path.isfile(full) else (comp if os.path.isfile(comp) else "")
    if not chosen:
        return []
    canonical_turns = []
    pending_tools = {}
    with open(chosen, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            if ('"USER_INPUT"' not in line) and ('"PLANNER_RESPONSE"' not in line):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            ts = safe_time_ms(obj.get("created_at"))
            tp = obj.get("type")
            if tp == "USER_INPUT":
                txt = clean_agy_user(obj.get("content") or "")
                if txt:
                    pending_tools = {}
                    canonical_turns.append({"index": len(canonical_turns), "role": "user", "timestamp": ts, "text": txt})
            elif tp == "PLANNER_RESPONSE":
                tcs = obj.get("tool_calls") or []
                has_tools = isinstance(tcs, list) and len(tcs) > 0
                if has_tools:
                    for tc in tcs:
                        nm = (tc.get("name") if isinstance(tc, dict) else None) or "tool"
                        pending_tools[nm] = pending_tools.get(nm, 0) + 1
                raw_c = obj.get("content")
                txt = raw_c.strip() if isinstance(raw_c, str) else ""
                phase = "commentary" if has_tools else "final"
                if not txt and has_tools:
                    sub_parts = []
                    for tc in tcs:
                        if not isinstance(tc, dict):
                            continue
                        nm = str(tc.get("name") or "").lower()
                        targs = tc.get("args") or tc.get("arguments")
                        if not isinstance(targs, dict):
                            continue
                        if nm == "finish":
                            val = targs.get("result")
                            if val is None:
                                val = targs.get("output")
                            if isinstance(val, str) and val.strip():
                                sub_parts.append(val.strip())
                            elif val is not None:
                                try:
                                    sub_parts.append(json.dumps(val, ensure_ascii=False, indent=2))
                                except Exception:
                                    pass
                        elif nm == "send_message":
                            msg = targs.get("Message") or targs.get("message")
                            if isinstance(msg, str) and msg.strip():
                                sub_parts.append(msg.strip())
                    if sub_parts:
                        txt = "\n\n".join(sub_parts)
                        phase = "final"
                if txt:
                    tools_used = [{"name": k, "count": v} for k, v in pending_tools.items()]
                    pending_tools = {}
                    canonical_turns.append({
                        "index": len(canonical_turns),
                        "role": "assistant",
                        "phase": phase,
                        "timestamp": ts,
                        "text": txt,
                        "toolsUsed": tools_used,
                    })
    return filter_canonical_turns(canonical_turns, include_commentary)


def format_image_attachment(img_path):
    if isinstance(img_path, str) and img_path.strip():
        clean_p = uri_to_path(img_path.strip())
        name = basename_pretty(clean_p) or "图片附件"
        return "[图片附件: " + name + "](<" + clean_p + ">)"
    return "[图片附件]"


def extract_codex_user_blocks(content):
    if isinstance(content, str):
        return clean_codex_user(content)
    if not isinstance(content, list):
        return ""
    parts = []
    for b in content:
        if isinstance(b, str):
            t = clean_codex_user(b)
            if t:
                parts.append(t)
        elif isinstance(b, dict):
            bt = b.get("type")
            if bt in ("text", "Text", "input_text") and isinstance(b.get("text"), str):
                t = clean_codex_user(b["text"])
                if t:
                    parts.append(t)
            elif bt in ("localImage", "LocalImage", "local_image", "input_image", "image"):
                img_path = b.get("path") or b.get("file_path") or b.get("image_path") or ""
                parts.append(format_image_attachment(img_path))
    return "\n".join(parts).strip()


def extract_codex_user_event_text(pl):
    if not isinstance(pl, dict):
        return ""
    parts = []
    if isinstance(pl.get("message"), str):
        t = clean_codex_user(pl["message"])
        if t:
            parts.append(t)
    elif pl.get("content") is not None:
        t = extract_codex_user_blocks(pl.get("content"))
        if t:
            parts.append(t)
    local_images = pl.get("local_images")
    if not isinstance(local_images, list):
        local_images = pl.get("localImages") if isinstance(pl.get("localImages"), list) else []
    for img in local_images:
        img_p = img if isinstance(img, str) else (img.get("path") if isinstance(img, dict) else "")
        parts.append(format_image_attachment(img_p))
    if not local_images and isinstance(pl.get("images"), list):
        for img in pl.get("images"):
            is_local = isinstance(img, str) and not img.startswith("data:") and not img.startswith("http")
            parts.append(format_image_attachment(img if is_local else ""))
    return "\n".join(parts).strip()


def extract_codex_agent_text(obj):
    if not isinstance(obj, dict):
        return ""
    if isinstance(obj.get("message"), str):
        return clean_codex_agent(obj["message"])
    if isinstance(obj.get("text"), str):
        return clean_codex_agent(obj["text"])
    content = obj.get("content")
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, str):
                t = clean_codex_agent(c)
                if t:
                    parts.append(t)
            elif isinstance(c, dict) and c.get("type") in ("output_text", "text", "Text") and isinstance(c.get("text"), str):
                t = clean_codex_agent(c["text"])
                if t:
                    parts.append(t)
        return "\n".join(parts).strip()
    return ""


def is_history_db_complete_for_rollout(hdb, tid, rpath):
    if not rpath or not os.path.isfile(rpath):
        return True
    try:
        file_size = os.path.getsize(rpath)
    except Exception:
        return True
    if file_size == 0:
        return True
    if not os.path.isfile(hdb):
        return False

    tables = ro_query(hdb, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    tnames = [str(r.get("name") or "") for r in tables]
    cands = [n for n in tnames if n == "thread_history_projection_state"] + [
        n for n in tnames if n != "thread_history_projection_state" and re.search(r"projection|cursor|state", n, re.I)
    ]
    for tbl in cands:
        if not re.match(r"^[A-Za-z0-9_]+$", tbl):
            continue
        cols = [str(c.get("name") or "") for c in ro_query(hdb, "PRAGMA table_info(" + tbl + ")")]
        cset = set(cols)
        if "thread_id" not in cset:
            continue
        offset_col = next((c for c in ("next_rollout_byte_offset", "rollout_byte_offset", "byte_offset", "projected_byte_offset") if c in cset), None)
        if not offset_col:
            continue
        sel = [offset_col]
        path_col = next((c for c in ("rollout_path", "source_rollout_path") if c in cset), None)
        status_col = next((c for c in ("status", "state") if c in cset), None)
        err_col = next((c for c in ("error", "last_error", "projection_error") if c in cset), None)
        if path_col:
            sel.append(path_col)
        if status_col:
            sel.append(status_col)
        if err_col:
            sel.append(err_col)
        rows = ro_query(hdb, "SELECT " + ", ".join(sel) + " FROM " + tbl + " WHERE thread_id = ?", (tid,))
        if not rows:
            return False
        row = rows[0]
        try:
            off = int(row.get(offset_col))
        except Exception:
            return False
        if off != file_size:
            return False
        if path_col and row.get(path_col):
            if uri_to_path(str(row.get(path_col))) != uri_to_path(rpath):
                return False
        if status_col and row.get(status_col):
            if str(row.get(status_col)).strip().lower() in ("error", "failed", "stalled", "corrupt", "incomplete"):
                return False
        if err_col and str(row.get(err_col) or "").strip():
            return False
        return True
    return False


def read_codex_canonical_from_history_db(hdb, tid):
    rows = ro_query(
        hdb,
        "SELECT item_type, item_json, created_at_ms FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal ASC",
        (tid,),
    )
    if not rows:
        return None
    canonical_turns = []
    pending_tools = {}
    for r in rows:
        try:
            item = json.loads(r.get("item_json") or "{}")
        except Exception:
            continue
        it = r.get("item_type")
        ts = safe_time_ms(r.get("created_at_ms"))
        if it == "userMessage":
            txt = extract_codex_user_blocks(item.get("content"))
            if txt:
                pending_tools = {}
                canonical_turns.append({"index": len(canonical_turns), "role": "user", "timestamp": ts, "text": txt})
        elif it == "agentMessage":
            txt = extract_codex_agent_text(item)
            phase = normalize_codex_phase(item.get("phase"))
            if not txt:
                continue
            tools_used = [{"name": k, "count": v} for k, v in pending_tools.items()]
            pending_tools = {}
            canonical_turns.append({
                "index": len(canonical_turns),
                "role": "assistant",
                "phase": phase,
                "timestamp": ts,
                "text": txt,
                "toolsUsed": tools_used,
            })
        elif it == "plan":
            txt = extract_codex_agent_text(item)
            if txt:
                canonical_turns.append({"index": len(canonical_turns), "role": "assistant", "phase": "plan", "timestamp": ts, "text": txt, "toolsUsed": []})
        elif it == "commandExecution":
            pending_tools["shell"] = pending_tools.get("shell", 0) + 1
        elif it == "fileChange":
            pending_tools["file_edit"] = pending_tools.get("file_edit", 0) + 1
        elif it == "webSearch":
            pending_tools["web_search"] = pending_tools.get("web_search", 0) + 1
        elif it == "mcpToolCall":
            nm = item.get("tool") or item.get("name") or "mcp"
            pending_tools[nm] = pending_tools.get(nm, 0) + 1
        elif it == "imageView":
            pending_tools["view_image"] = pending_tools.get("view_image", 0) + 1
    return canonical_turns


def resolve_readable_rollout(rpath):
    if not rpath:
        return "", False
    if os.path.isfile(rpath):
        return rpath, rpath.lower().endswith(".zst")
    if not rpath.lower().endswith(".zst") and os.path.isfile(rpath + ".zst"):
        return rpath + ".zst", True
    return "", False


def _iter_rollout_lines(rpath, compressed):
    if not compressed:
        with open(rpath, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                yield line
        return
    # Try Python zstandard first, then zstd CLI
    try:
        import zstandard
        with open(rpath, "rb") as f:
            dctx = zstandard.ZstdDecompressor()
            data = dctx.decompress(f.read())
        for line in data.decode("utf-8", errors="replace").splitlines():
            yield line
        return
    except Exception:
        pass
    zstd_bin = shutil.which("zstd")
    if zstd_bin:
        proc = subprocess.Popen([zstd_bin, "-dc", rpath], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            for raw_ln in proc.stdout:
                yield raw_ln.decode("utf-8", errors="replace")
        finally:
            try:
                proc.wait(timeout=5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


def read_codex_canonical_from_rollout(rpath, compressed=False):
    if not rpath or not os.path.isfile(rpath):
        return [], False
    records = []
    has_event_user_msg = False
    try:
        for line in _iter_rollout_lines(rpath, compressed):
            if not line.strip():
                continue
            if ('"event_msg"' not in line) and ('"response_item"' not in line):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            records.append(obj)
            if obj.get("type") == "event_msg":
                pl = obj.get("payload") or {}
                pt = pl.get("type")
                it = (pl.get("item") or {}).get("type") if isinstance(pl.get("item"), dict) else None
                if pt == "user_message" or (pt == "item_completed" and it in ("UserMessage", "userMessage")):
                    has_event_user_msg = True
    except Exception:
        return [], False

    turn_groups = []
    current_group = [None]
    pending_tools = [{}]
    saw_rollback = [False]

    def flush_group():
        g = current_group[0]
        if g and g["messages"]:
            turn_groups.append(g)
        current_group[0] = None

    def ensure_group():
        if current_group[0] is None:
            current_group[0] = {"started": False, "completed": False, "messages": []}
        return current_group[0]

    def merge_tools(existing_list, tool_dict):
        if not tool_dict:
            return existing_list
        merged = {}
        for t in existing_list or []:
            nm = t.get("name") or "tool"
            merged[nm] = merged.get(nm, 0) + int(t.get("count") or 1)
        for k, v in tool_dict.items():
            merged[k] = merged.get(k, 0) + v
        return [{"name": k, "count": v} for k, v in merged.items()]

    def add_user(ts, txt):
        if not txt:
            return
        g = current_group[0]
        if g and g["messages"]:
            last = g["messages"][-1]
            if last["role"] == "user" and last["text"] == txt:
                return
        if g and (g["completed"] or any(m["role"] == "assistant" for m in g["messages"]) or (not g["started"] and g["messages"])):
            flush_group()
        g = ensure_group()
        pending_tools[0] = {}
        g["messages"].append({"role": "user", "timestamp": ts, "text": txt})

    def add_assistant(ts, txt, raw_phase, from_task_complete=False):
        if not txt:
            return
        phase = normalize_codex_phase(raw_phase)
        if current_group[0] and current_group[0]["completed"]:
            flush_group()
        g = ensure_group()
        if g["messages"]:
            last = g["messages"][-1]
            if last["role"] == "assistant" and last["text"] == txt:
                if from_task_complete and last.get("phase") == "commentary":
                    last["phase"] = "final"
                elif not from_task_complete and phase == "commentary" and last.get("phase") == "final":
                    last["phase"] = "commentary"
                if pending_tools[0]:
                    last["toolsUsed"] = merge_tools(last.get("toolsUsed"), pending_tools[0])
                    pending_tools[0] = {}
                return
        tools_used = [{"name": k, "count": v} for k, v in pending_tools[0].items()]
        pending_tools[0] = {}
        g["messages"].append({"role": "assistant", "phase": phase, "timestamp": ts, "text": txt, "toolsUsed": tools_used})

    def handle_turn_start():
        g = current_group[0]
        if g and (g["completed"] or g["started"] or any(m["role"] == "assistant" for m in g["messages"])):
            flush_group()
        g = ensure_group()
        g["started"] = True

    def handle_turn_end():
        if current_group[0]:
            current_group[0]["completed"] = True
            flush_group()
        pending_tools[0] = {}

    def handle_rollback(num_turns):
        saw_rollback[0] = True
        flush_group()
        pending_tools[0] = {}
        try:
            n = max(0, int(num_turns or 0))
        except Exception:
            n = 0
        if n <= 0 or not turn_groups:
            return
        user_group_indices = [idx for idx, grp in enumerate(turn_groups) if any(m.get("role") == "user" for m in grp["messages"])]
        if user_group_indices:
            drop_from = user_group_indices[0] if n >= len(user_group_indices) else user_group_indices[len(user_group_indices) - n]
            del turn_groups[drop_from:]
        else:
            del turn_groups[max(0, len(turn_groups) - n):]

    for obj in records:
        ts = safe_time_ms(obj.get("timestamp"))
        tp = obj.get("type")
        pl = obj.get("payload") or {}
        if not isinstance(pl, dict):
            continue
        if tp == "event_msg":
            pt = pl.get("type")
            if pt in ("task_started", "turn_started"):
                handle_turn_start()
            elif pt == "user_message":
                add_user(ts, extract_codex_user_event_text(pl))
            elif pt == "agent_message":
                add_assistant(ts, extract_codex_agent_text(pl), pl.get("phase"))
            elif pt == "item_completed":
                item = pl.get("item") if isinstance(pl.get("item"), dict) else {}
                it = item.get("type")
                if it in ("UserMessage", "userMessage"):
                    add_user(ts, extract_codex_user_blocks(item.get("content")))
                elif it in ("AgentMessage", "agentMessage"):
                    add_assistant(ts, extract_codex_agent_text(item), item.get("phase"))
                elif it in ("Plan", "plan"):
                    add_assistant(ts, extract_codex_agent_text(item), "plan")
            elif pt in ("task_complete", "turn_complete"):
                if pl.get("last_agent_message"):
                    add_assistant(ts, clean_codex_agent(str(pl.get("last_agent_message"))), "final", from_task_complete=True)
                handle_turn_end()
            elif pt == "turn_aborted":
                handle_turn_end()
            elif pt == "thread_rolled_back":
                handle_rollback(pl.get("num_turns") if pl.get("num_turns") is not None else pl.get("numTurns"))
        elif tp == "response_item":
            pt = pl.get("type")
            if pt == "message":
                role = pl.get("role")
                if role == "user" and not has_event_user_msg:
                    add_user(ts, extract_codex_user_blocks(pl.get("content")))
                elif role == "assistant":
                    add_assistant(ts, extract_codex_agent_text(pl), pl.get("phase"))
            elif pt in ("function_call", "custom_tool_call"):
                nm = pl.get("name") or "tool"
                pending_tools[0][nm] = pending_tools[0].get(nm, 0) + 1
            elif pt == "web_search_call":
                pending_tools[0]["web_search"] = pending_tools[0].get("web_search", 0) + 1

    flush_group()
    canonical_turns = []
    for g in turn_groups:
        for msg in g["messages"]:
            m = dict(msg)
            m["index"] = len(canonical_turns)
            canonical_turns.append(m)
    return canonical_turns, saw_rollback[0]


def read_codex_turns(tid, include_commentary=False):
    hdb = os.path.join(CODEX_DIR, "thread_history_1.sqlite")
    sdb = os.path.join(CODEX_DIR, "state_5.sqlite")
    trows = ro_query(sdb, "SELECT rollout_path FROM threads WHERE id = ?", (tid,))
    raw_rpath = uri_to_path(trows[0]["rollout_path"]) if trows and trows[0].get("rollout_path") else ""
    rpath, compressed = resolve_readable_rollout(raw_rpath)
    has_rollout = bool(rpath)

    can_decompress = True
    if compressed:
        can_decompress = bool(shutil.which("zstd"))
        if not can_decompress:
            try:
                import zstandard  # noqa: F401
                can_decompress = True
            except Exception:
                can_decompress = False

    if (not has_rollout) or (compressed and not can_decompress) or ((not compressed) and is_history_db_complete_for_rollout(hdb, tid, rpath)):
        db_turns = read_codex_canonical_from_history_db(hdb, tid)
        if db_turns:
            return filter_canonical_turns(db_turns, include_commentary)

    if has_rollout and can_decompress:
        canonical_turns, saw_rollback = read_codex_canonical_from_rollout(rpath, compressed=compressed)
        if canonical_turns or saw_rollback:
            return filter_canonical_turns(canonical_turns, include_commentary)

    fallback_db = read_codex_canonical_from_history_db(hdb, tid)
    if fallback_db:
        return filter_canonical_turns(fallback_db, include_commentary)
    return []


def cmd_read(args):
    src = args.get("source") or ""
    tid = str(args.get("id") or "").strip()
    if not is_safe_thread_id(tid):
        return {"error": "无效的对话 ID 格式: " + tid}
    inc = bool(args.get("includeCommentary"))
    # Use limit=0 so older threads past the newest 500 retain their real title/projectPath/threadCwd
    idx = build_index({
        "source": src if src in ("agy", "codex") else "all",
        "includeArchived": True,
        "includeSubagents": True,
        "limit": 0,
        "projectLabelHints": args.get("projectLabelHints") or {},
    })
    meta = None
    for t in idx["threads"]:
        if (not src or t["source"] == src) and t["id"] == tid:
            meta = t
            src = t["source"]
            break
    if not src:
        t_full = os.path.join(AGY_APP, "brain", tid, ".system_generated", "logs", "transcript_full.jsonl")
        t_cmp = os.path.join(AGY_APP, "brain", tid, ".system_generated", "logs", "transcript.jsonl")
        src = "agy" if (os.path.isfile(t_full) or os.path.isfile(t_cmp)) else "codex"
    turns = read_agy_turns(tid, inc) if src == "agy" else read_codex_turns(tid, inc)
    all_canonical = read_agy_turns(tid, True) if (not inc and src == "agy") else (read_codex_turns(tid, True) if not inc else turns)
    if (meta is None) and (not turns) and (not all_canonical):
        return {"error": "未找到远端对话: " + str(src) + ":" + tid}
    return {
        "thread": meta or {"source": src, "id": tid, "title": str(src).upper() + " " + tid[:8], "projectKey": GENERAL_KEY, "projectName": "未知项目", "projectPath": "", "threadCwd": "", "updatedAt": 0},
        "totalTurns": len(turns),
        "canonicalTotalTurns": len(all_canonical),
        "turns": turns,
    }


def cmd_search(args):
    query = (args.get("query") or "").strip()
    ql = query.lower()
    src_filter = args.get("source") or "all"
    proj_filter = (args.get("project") or "").strip().lower()
    limit = min(max(int(args.get("limit") or 20), 1), 60)
    scan_offset = max(0, int(args.get("scanOffset") or 0))
    meta_offset = max(0, int(args.get("metaOffset") or 0))
    skip_metadata = bool(args.get("skipMetadata")) or (scan_offset > 0)
    scan_limit = min(max(int(args.get("scanLimit") or 35), 5), 150)

    idx = build_index({
        "limit": 0,
        "includeArchived": bool(args.get("includeArchived")),
        "projectLabelHints": args.get("projectLabelHints") or {},
    })
    cands = []
    for t in idx["threads"]:
        if src_filter != "all" and t["source"] != src_filter:
            continue
        if proj_filter and proj_filter != "all" and proj_filter != "*":
            pk = (t.get("projectKey") or "").lower()
            pn = (t.get("projectName") or "").lower()
            pp = (t.get("projectPath") or "").lower()
            if proj_filter not in pk and proj_filter not in pn and proj_filter not in pp:
                continue
        cands.append(t)

    all_meta = []
    meta_seen = set()
    for t in cands:
        hay = (t["title"] + "\n" + (t.get("preview") or "") + "\n" + (t.get("memorySummary") or "") + "\n" + (t.get("id") or "")).lower()
        if ql in hay:
            key = (t["source"], t["id"])
            meta_seen.add(key)
            item = dict(t)
            item["matchType"] = "metadata"
            item["snippet"] = t.get("preview") or t["title"]
            all_meta.append(item)

    matches = []
    has_more_meta = False
    next_meta_offset = None
    if not skip_metadata:
        meta_page = all_meta[meta_offset : meta_offset + limit]
        matches.extend(meta_page)
        if meta_offset + len(meta_page) < len(all_meta):
            has_more_meta = True
            next_meta_offset = meta_offset + len(meta_page)

    body_cands = [t for t in cands if (t["source"], t["id"]) not in meta_seen]
    window = body_cands[scan_offset : scan_offset + scan_limit]
    scanned = 0
    stopped_early = False
    for t in window:
        if len(matches) >= limit:
            stopped_early = True
            break
        scanned += 1
        turns = read_agy_turns(t["id"], False) if t["source"] == "agy" else read_codex_turns(t["id"], False)
        for turn in turns:
            txt = turn.get("text") or ""
            pos = txt.lower().find(ql)
            if pos >= 0:
                st = max(0, pos - 50)
                en = min(len(txt), pos + len(query) + 110)
                snip = ("…" if st > 0 else "") + re.sub(r"\s+", " ", txt[st:en]) + ("…" if en < len(txt) else "")
                item = dict(t)
                item["matchType"] = "content"
                item["matchedTurnIndex"] = turn["index"]
                item["snippet"] = snip
                matches.append(item)
                break

    scanned_through = min(scan_offset + scanned, len(body_cands))
    has_more = scanned_through < len(body_cands)
    needs_skip_meta = has_more and (scanned_through == scan_offset)
    return {
        "threads": matches[:limit],
        "totalMatching": len(matches),
        "coverage": {
            "totalCandidates": len(cands),
            "metadataScanned": len(cands),
            "metadataMatches": len(meta_seen),
            "metadataOffset": len(meta_seen) if skip_metadata else meta_offset,
            "hasMoreMetadata": has_more_meta,
            "nextMetaOffset": next_meta_offset,
            "contentEligible": len(body_cands),
            "contentScanOffset": scan_offset,
            "contentScanned": scanned,
            "contentScannedThrough": scanned_through,
            "hasMoreContent": has_more,
            "nextScanOffset": scanned_through if has_more else None,
            "nextScanRequiresSkipMetadata": needs_skip_meta,
            "stoppedEarlyByLimit": stopped_early,
        },
    }


def find_node():
    cands = []
    w = shutil.which("node")
    if w:
        cands.append(w)
    cands.extend(["/usr/local/bin/node", "/usr/bin/node", os.path.join(HOME, ".local", "bin", "node")])
    nvm_dir = os.path.join(HOME, ".nvm", "versions", "node")
    if os.path.isdir(nvm_dir):
        for v in sorted(os.listdir(nvm_dir), reverse=True):
            cands.append(os.path.join(nvm_dir, v, "bin", "node"))
    seen = set()
    for c in cands:
        if not c or c in seen or not os.path.isfile(c) or not os.access(c, os.X_OK):
            continue
        seen.add(c)
        try:
            ver = subprocess.check_output([c, "-v"], stderr=subprocess.STDOUT, timeout=3).decode("utf-8", "replace").strip()
            m = re.match(r"v(\d+)\.", ver)
            if m and int(m.group(1)) >= 18:
                return c, ver
        except Exception:
            pass
    return "", ""


def cmd_probe():
    node_path, node_ver = find_node()
    plugin_json = os.path.join(AGY_CFG, "plugins", "cross-threads", "plugin.json")
    deployed_ver = ""
    if os.path.isfile(plugin_json):
        try:
            with open(plugin_json, "r", encoding="utf-8") as f:
                deployed_ver = json.load(f).get("version") or "installed"
        except Exception:
            deployed_ver = "installed"
    codex_cfg = os.path.join(CODEX_DIR, "config.toml")
    codex_configured = False
    if os.path.isfile(codex_cfg):
        try:
            with open(codex_cfg, "r", encoding="utf-8", errors="replace") as f:
                codex_configured = "[mcp_servers.cross_threads]" in f.read()
        except Exception:
            pass
    return {
        "hostname": socket.gethostname(),
        "home": HOME,
        "nodePath": node_path,
        "nodeVersion": node_ver,
        "pythonVersion": ".".join([str(x) for x in sys.version_info[:3]]),
        "hasAgy": os.path.isfile(os.path.join(AGY_APP, "conversation_summaries.db")) or os.path.isdir(os.path.join(AGY_CFG, "projects")),
        "hasCodex": os.path.isfile(os.path.join(CODEX_DIR, "state_5.sqlite")) or os.path.isfile(codex_cfg),
        "remotePluginVersion": deployed_ver,
        "remoteCodexConfigured": codex_configured,
    }


BLOCKED_BASENAMES = set([
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_xmss", "id_ed25519_sk", "id_ecdsa_sk",
    ".netrc", "_netrc", ".git-credentials", ".npmrc", ".yarnrc.yml", ".pypirc", ".pgpass", ".my.cnf",
    ".envrc", ".vault-token", ".s3cfg", ".boto",
    "shadow", "gshadow", "master.passwd", "authorized_keys",
    "credentials.json", "credentials.db", "adc.json", "application_default_credentials.json", "auth.json",
    "cookies.sqlite", "logins.json", "key4.db", "cert9.db", "signons.sqlite", "login data",
    ".bash_history", ".zsh_history", ".python_history", ".node_repl_history", "consolehost_history.txt",
    ".env", ".env.local", ".env.production", ".env.development",
])
SAFE_ENV_BASENAMES = set([
    ".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema",
])
BLOCKED_EXTS = set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk", ".ovpn", ".pkcs12", ".tfstate", ".tfvars"])
SENSITIVE_ROOT_SEGMENTS = set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".codex", ".git"])
IMAGE_MIME_BY_EXT = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
}


def assert_safe_readable_path(p):
    if "\x00" in p:
        raise ValueError("出于安全策略，文件路径不能包含空字节")
    norm = os.path.normpath(p)
    lower = norm.replace("\\", "/").lower()
    raw_base = os.path.basename(norm).lower()
    base = raw_base.rstrip(". ") or raw_base
    ext = os.path.splitext(base)[1].lower()
    if base in BLOCKED_BASENAMES or ext in BLOCKED_EXTS or base.endswith(".tfstate.backup"):
        raise ValueError("出于安全策略，只读链接访问已屏蔽私钥与凭据类文件: " + base)
    if re.match(r"^id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?:[._-]|$)", base) and not base.endswith(".pub"):
        raise ValueError("出于安全策略，只读链接访问已屏蔽私钥文件: " + base)
    if (base == ".env" or base.startswith(".env.")) and base not in SAFE_ENV_BASENAMES:
        raise ValueError("出于安全策略，只读链接访问已屏蔽环境变量凭据文件: " + base)
    if re.search(r"/\.ssh(?:/|$)", lower) and not re.search(r"/\.ssh/[^/]+\.pub$", lower):
        raise ValueError("出于安全策略，禁止通过链接工具读取 ~/.ssh 目录或私钥配置: " + (base or ".ssh"))
    if (
        re.search(r"/\.aws(?:/|$)", lower)
        or re.search(r"/\.gnupg(?:/|$)", lower)
        or re.search(r"/\.kube(?:/|$)", lower)
        or re.search(r"/\.azure(?:/|$)", lower)
        or re.search(r"/\.git/config$", lower)
        or re.search(r"/\.cargo/credentials(?:\.toml)?$", lower)
        or re.search(r"/\.config/gcloud(?:/|$)", lower)
        or re.search(r"/\.config/gh/hosts\.yml$", lower)
        or re.search(r"/\.docker/config\.json$", lower)
        or re.search(r"/\.codex/auth\.json$", lower)
        or re.search(r"/\.gemini/(?:oauth_creds|google_accounts|[^/]*credentials[^/]*|[^/]*token[^/]*)\.json$", lower)
    ):
        raise ValueError("出于安全策略，禁止通过链接工具读取凭据目录文件: " + base)
    if re.match(r"^/dev(?:/|$)", lower) or re.match(r"^/proc/.*/(?:environ|cmdline|mem|maps|fd(?:/|$))", lower):
        raise ValueError("出于安全策略，禁止读取系统特殊设备或进程敏感文件: " + norm)
    return norm


def _is_path_inside(child, root):
    c = os.path.normpath(child)
    r = os.path.normpath(root)
    if c == r:
        return True
    pfx = r if r.endswith(os.sep) else (r + os.sep)
    return c.startswith(pfx)


def is_safe_allowed_read_root(p):
    if not p:
        return False
    norm = os.path.normpath(os.path.expanduser(p))
    slash = norm.replace("\\", "/").rstrip("/") or "/"
    lower = slash.lower()
    if lower == "/" or re.match(r"^[a-z]:$", lower):
        return False
    if re.match(r"^/(?:etc|dev|proc|sys|boot|root)(?:/|$)", lower):
        return False
    home_real = os.path.realpath(HOME)
    if norm == HOME or norm == home_real or _is_path_inside(HOME, norm) or _is_path_inside(home_real, norm):
        return False
    segs = [s for s in lower.split("/") if s]
    for seg in segs:
        if seg in SENSITIVE_ROOT_SEGMENTS:
            return False
    if ".gemini" in segs:
        gi = segs.index(".gemini")
        sub1 = segs[gi + 1] if gi + 1 < len(segs) else ""
        sub2 = segs[gi + 2] if gi + 2 < len(segs) else ""
        if not (sub1 == "antigravity" and sub2 in ("brain", "scratch")):
            return False
    return True


def resolve_real_allowed_roots(raw_roots):
    out = []
    seen = set()
    for r in raw_roots or []:
        if not isinstance(r, str) or not r.strip():
            continue
        exp = os.path.expanduser(r.strip())
        if not is_safe_allowed_read_root(exp):
            continue
        if not os.path.exists(exp):
            continue
        try:
            rr = os.path.realpath(exp)
        except Exception:
            continue
        if not is_safe_allowed_read_root(rr):
            continue
        if rr not in seen:
            seen.add(rr)
            out.append(rr)
    return out


def sniff_binary_bytes(buf):
    if not buf:
        return False
    n = min(len(buf), 4096)
    suspicious = 0
    for i in range(n):
        b = buf[i] if isinstance(buf[i], int) else ord(buf[i])
        if b == 0:
            return True
        if b < 7 or (14 < b < 32):
            suspicious += 1
    return (suspicious / float(n)) > 0.3


def render_pdf_page_pdftoppm(pdf_path, pno):
    ppm = shutil.which("pdftoppm")
    if not ppm:
        return ""
    td = tempfile.mkdtemp(prefix="ct_pdf_")
    try:
        out_prefix = os.path.join(td, "page")
        subprocess.check_call(
            [ppm, "-png", "-r", "140", "-f", str(pno), "-l", str(pno), "-singlefile", pdf_path, out_prefix],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=12,
        )
        png_path = out_prefix + ".png"
        if os.path.isfile(png_path) and os.path.getsize(png_path) <= 1800000:
            with open(png_path, "rb") as f:
                return base64.b64encode(f.read()).decode("ascii")
    except Exception:
        pass
    finally:
        shutil.rmtree(td, ignore_errors=True)
    return ""


def extract_remote_pdf(pdf_path, page_req, max_chars, render_image):
    result = {
        "extractor": "none",
        "totalPages": None,
        "page": page_req if page_req > 0 else 1,
        "content": "",
        "truncated": False,
        "imageBase64": "",
        "imageMime": "image/png",
    }
    try:
        import fitz
        doc = fitz.open(pdf_path)
        total = len(doc)
        result["extractor"] = "fitz"
        result["totalPages"] = total
        if total > 0:
            if page_req > 0:
                p_idx = min(max(page_req, 1), total) - 1
                result["page"] = p_idx + 1
                txt = (doc[p_idx].get_text("text") or "").strip()
                if len(txt) > max_chars:
                    txt = txt[:max_chars]
                    result["truncated"] = True
                result["content"] = txt
            else:
                parts = []
                used = 0
                for idx in range(total):
                    pt = (doc[idx].get_text("text") or "").strip()
                    hdr = "--- Page " + str(idx + 1) + "/" + str(total) + " ---\n"
                    chunk = hdr + pt + "\n\n"
                    if used + len(chunk) > max_chars:
                        rem = max(0, max_chars - used)
                        if rem > len(hdr) + 40:
                            parts.append(chunk[:rem])
                        result["truncated"] = True
                        break
                    parts.append(chunk)
                    used += len(chunk)
                result["content"] = "".join(parts).strip()
            if render_image or len(result["content"]) < 80:
                p_idx = min(max(result["page"], 1), total) - 1
                pix = doc[p_idx].get_pixmap(dpi=140)
                png_bytes = pix.tobytes("png")
                if len(png_bytes) <= 1800000:
                    result["imageBase64"] = base64.b64encode(png_bytes).decode("ascii")
        doc.close()
        return result
    except Exception:
        pass

    for mod_name in ("pypdf", "PyPDF2"):
        try:
            mod = __import__(mod_name)
            reader = mod.PdfReader(pdf_path)
            total = len(reader.pages)
            result["extractor"] = mod_name
            result["totalPages"] = total
            if total > 0:
                if page_req > 0:
                    p_idx = min(max(page_req, 1), total) - 1
                    result["page"] = p_idx + 1
                    txt = (reader.pages[p_idx].extract_text() or "").strip()
                    if len(txt) > max_chars:
                        txt = txt[:max_chars]
                        result["truncated"] = True
                    result["content"] = txt
                else:
                    parts = []
                    used = 0
                    for idx in range(total):
                        pt = (reader.pages[idx].extract_text() or "").strip()
                        hdr = "--- Page " + str(idx + 1) + "/" + str(total) + " ---\n"
                        chunk = hdr + pt + "\n\n"
                        if used + len(chunk) > max_chars:
                            rem = max(0, max_chars - used)
                            if rem > len(hdr) + 40:
                                parts.append(chunk[:rem])
                            result["truncated"] = True
                            break
                        parts.append(chunk)
                        used += len(chunk)
                    result["content"] = "".join(parts).strip()
                if render_image or len(result["content"]) < 80:
                    result["imageBase64"] = render_pdf_page_pdftoppm(pdf_path, result["page"])
            return result
        except Exception:
            pass

    pinfo = shutil.which("pdfinfo")
    if pinfo:
        try:
            info_out = subprocess.check_output([pinfo, pdf_path], stderr=subprocess.DEVNULL, timeout=6).decode("utf-8", "replace")
            for ln in info_out.splitlines():
                if ln.lower().startswith("pages:"):
                    result["totalPages"] = int(ln.split(":", 1)[1].strip())
                    break
        except Exception:
            pass

    p2t = shutil.which("pdftotext")
    if p2t:
        try:
            cmd = [p2t]
            if page_req > 0:
                cmd.extend(["-f", str(page_req), "-l", str(page_req)])
            cmd.extend([pdf_path, "-"])
            out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=12).decode("utf-8", "replace").strip()
            result["extractor"] = "pdftotext"
            if len(out) > max_chars:
                out = out[:max_chars]
                result["truncated"] = True
            result["content"] = out
        except Exception:
            pass

    if render_image or len(result["content"]) < 80:
        b64 = render_pdf_page_pdftoppm(pdf_path, result["page"])
        if b64:
            result["imageBase64"] = b64
            if result["extractor"] == "none":
                result["extractor"] = "pdftoppm"
    return result


def cmd_read_file(args):
    raw_path = (args.get("path") or "").strip()
    base_dir = (args.get("baseDir") or "").strip()
    if raw_path.startswith("~"):
        raw_path = os.path.expanduser(raw_path)
    if base_dir.startswith("~"):
        base_dir = os.path.expanduser(base_dir)
    if base_dir and not os.path.isabs(raw_path):
        raw_path = os.path.join(base_dir, raw_path)
    try:
        candidate_path = assert_safe_readable_path(raw_path)
    except Exception as e:
        return {"ok": False, "error": str(e)}

    enforce_roots = bool(args.get("enforceAllowedRoots"))
    raw_allowed_roots = args.get("allowedRoots") or []
    real_allowed_roots = resolve_real_allowed_roots(raw_allowed_roots) if enforce_roots else []
    if enforce_roots:
        lex_roots = []
        for r in raw_allowed_roots:
            if isinstance(r, str) and r.strip():
                exp = os.path.normpath(os.path.expanduser(r.strip()))
                if is_safe_allowed_read_root(exp):
                    lex_roots.append(exp)
        in_lex = any(_is_path_inside(candidate_path, root) for root in lex_roots)
        in_real_pre = any(_is_path_inside(candidate_path, root) for root in real_allowed_roots)
        if not (in_lex or in_real_pre):
            return {
                "ok": False,
                "error": "出于安全策略，模型仅允许读取该远端主机获准目录（已索引项目目录、Artifact 目录或已配置白名单目录）内的文件；目标路径不在允许范围内: " + candidate_path,
            }

    if not os.path.exists(candidate_path):
        return {"ok": False, "error": "远端文件或目录不存在: " + candidate_path}

    try:
        safe_path = assert_safe_readable_path(os.path.realpath(candidate_path))
    except Exception as e:
        return {"ok": False, "error": str(e)}

    if enforce_roots:
        if not real_allowed_roots or not any(_is_path_inside(safe_path, root) for root in real_allowed_roots):
            return {
                "ok": False,
                "error": "出于安全策略，模型仅允许读取该远端主机获准目录（已索引项目目录、Artifact 目录或已配置白名单目录）内的文件；目标真实路径不在允许范围内: " + safe_path,
            }

    try:
        st = os.stat(safe_path)
    except Exception as e:
        return {"ok": False, "error": "无法读取远端文件状态: " + str(e)}

    ext = os.path.splitext(safe_path)[1].lower()
    base = basename_pretty(safe_path)
    max_chars = min(max(int(args.get("maxChars") or 24000), 1000), 100000)

    if stat_mod.S_ISDIR(st.st_mode):
        entries = []
        try:
            for nm in os.listdir(safe_path):
                full = os.path.normpath(os.path.join(safe_path, nm))
                try:
                    ent_real = os.path.realpath(full)
                    assert_safe_readable_path(ent_real)
                    if enforce_roots and not any(_is_path_inside(ent_real, root) for root in real_allowed_roots):
                        continue
                except Exception:
                    continue
                is_dir = os.path.isdir(ent_real)
                sz = 0
                if not is_dir:
                    try:
                        sz = os.path.getsize(ent_real)
                    except Exception:
                        sz = 0
                entries.append({
                    "name": nm,
                    "kind": "dir" if is_dir else "file",
                    "size": sz,
                    "path": full,
                    "ext": "" if is_dir else os.path.splitext(nm)[1].lower(),
                })
        except Exception as e:
            return {"ok": False, "error": "读取目录失败: " + str(e)}
        entries.sort(key=lambda x: (0 if x["kind"] == "dir" else 1, x["name"].lower()))
        return {
            "ok": True,
            "kind": "directory",
            "path": safe_path,
            "dirPath": safe_path,
            "basename": base,
            "ext": "",
            "mimeType": "inode/directory",
            "size": 0,
            "mtimeMs": int(st.st_mtime * 1000),
            "entries": entries[:200],
            "totalEntries": len(entries),
            "truncated": len(entries) > 200,
        }

    if not stat_mod.S_ISREG(st.st_mode):
        return {"ok": False, "error": "目标不是常规文件或目录: " + safe_path}

    dir_path = os.path.dirname(safe_path) or "/"

    if ext in IMAGE_MIME_BY_EXT:
        mime = IMAGE_MIME_BY_EXT[ext]
        b64 = ""
        skipped = ""
        if st.st_size <= 2 * 1024 * 1024:
            with open(safe_path, "rb") as f:
                b64 = base64.b64encode(f.read()).decode("ascii")
        else:
            skipped = "too_large"
        return {
            "ok": True,
            "kind": "image",
            "path": safe_path,
            "dirPath": dir_path,
            "basename": base,
            "ext": ext,
            "mimeType": mime,
            "size": st.st_size,
            "mtimeMs": int(st.st_mtime * 1000),
            "imageBase64": b64,
            "imageDataUrl": ("data:" + mime + ";base64," + b64) if b64 else "",
            "imageSkippedReason": skipped,
        }

    if ext == ".pdf":
        page_req = int(args.get("page") or 0)
        render_img = bool(args.get("renderImage"))
        pdf_res = {
            "extractor": "none",
            "totalPages": None,
            "page": page_req if page_req > 0 else 1,
            "content": "",
            "truncated": False,
            "imageBase64": "",
            "imageMime": "image/png",
        }
        if st.st_size <= 50 * 1024 * 1024:
            pdf_res = extract_remote_pdf(safe_path, page_req, max_chars, render_img)
        b64 = pdf_res.get("imageBase64") or ""
        return {
            "ok": True,
            "kind": "pdf",
            "path": safe_path,
            "dirPath": dir_path,
            "basename": base,
            "ext": ext,
            "mimeType": "application/pdf",
            "size": st.st_size,
            "mtimeMs": int(st.st_mtime * 1000),
            "page": pdf_res.get("page") or 1,
            "totalPages": pdf_res.get("totalPages"),
            "extractor": pdf_res.get("extractor") or "none",
            "content": pdf_res.get("content") or "",
            "truncated": bool(pdf_res.get("truncated")),
            "imageBase64": b64,
            "imageDataUrl": ("data:" + (pdf_res.get("imageMime") or "image/png") + ";base64," + b64) if b64 else "",
        }

    with open(safe_path, "rb") as f:
        probe = f.read(4096)
    if sniff_binary_bytes(probe):
        return {
            "ok": True,
            "kind": "binary",
            "path": safe_path,
            "dirPath": dir_path,
            "basename": base,
            "ext": ext,
            "mimeType": "application/octet-stream",
            "size": st.st_size,
            "mtimeMs": int(st.st_mtime * 1000),
        }

    max_stream_bytes = 128 * 1024 * 1024
    anchor_start = args.get("anchorStartLine")
    anchor_end = args.get("anchorEndLine")
    req_start = int(args.get("startLine") or 0)
    req_end = int(args.get("endLine") or 0)

    start_line = req_start or 1
    if not req_start and anchor_start:
        start_line = max(1, int(anchor_start) - 25) if int(anchor_start) > 120 else 1

    out_lines = []
    used = 0
    actual_end = start_line - 1
    cut_by_char = False
    file_byte_truncated = False
    total_lines = 0

    if st.st_size <= 8 * 1024 * 1024:
        with open(safe_path, "rb") as f:
            raw_bytes = f.read()
        raw_text = raw_bytes.decode("utf-8", errors="replace")
        if raw_text.startswith("\ufeff"):
            raw_text = raw_text[1:]
        raw_text = raw_text.replace("\r\n", "\n")
        all_lines = raw_text.split("\n")
        total_lines = len(all_lines)
        start_line = min(max(1, start_line), max(1, total_lines))
        end_line = min(max(start_line, req_end or total_lines), max(1, total_lines))
        actual_end = start_line - 1
        for ln in range(start_line, end_line + 1):
            lt = all_lines[ln - 1]
            if out_lines and used + len(lt) + 1 > max_chars:
                cut_by_char = True
                break
            if not out_lines and len(lt) > max_chars:
                out_lines.append(lt[:max_chars])
                actual_end = ln
                cut_by_char = True
                break
            out_lines.append(lt)
            used += len(lt) + 1
            actual_end = ln
    else:
        bytes_read = 0
        with open(safe_path, "rb") as f:
            for raw_ln in f:
                bytes_read += len(raw_ln)
                if bytes_read > max_stream_bytes:
                    file_byte_truncated = True
                    break
                total_lines += 1
                if total_lines < start_line:
                    continue
                if req_end > 0 and total_lines > req_end:
                    if bytes_read >= 8 * 1024 * 1024:
                        file_byte_truncated = bytes_read < st.st_size
                        break
                    continue
                if cut_by_char:
                    if bytes_read >= 8 * 1024 * 1024:
                        file_byte_truncated = bytes_read < st.st_size
                        break
                    continue
                lt = raw_ln.decode("utf-8", errors="replace").rstrip("\r\n")
                if total_lines == 1 and lt.startswith("\ufeff"):
                    lt = lt[1:]
                if out_lines and used + len(lt) + 1 > max_chars:
                    cut_by_char = True
                    continue
                if not out_lines and len(lt) > max_chars:
                    out_lines.append(lt[:max_chars])
                    actual_end = total_lines
                    cut_by_char = True
                    continue
                out_lines.append(lt)
                used += len(lt) + 1
                actual_end = total_lines
        if not out_lines and start_line > total_lines:
            return {"ok": False, "error": "请求的起始行超出文件范围: L" + str(start_line) + " / L" + str(total_lines)}

    has_more_lines = (actual_end < total_lines) or file_byte_truncated
    truncated = cut_by_char or file_byte_truncated or ((not req_end) and (actual_end < total_lines))

    is_md = ext in (".md", ".markdown", ".mdx")
    return {
        "ok": True,
        "kind": "markdown" if is_md else "text",
        "path": safe_path,
        "dirPath": dir_path,
        "basename": base,
        "ext": ext,
        "mimeType": "text/markdown" if is_md else "text/plain",
        "size": st.st_size,
        "mtimeMs": int(st.st_mtime * 1000),
        "content": "\n".join(out_lines),
        "totalLines": total_lines,
        "startLine": start_line,
        "endLine": max(start_line, actual_end),
        "highlightStartLine": anchor_start or (req_start or None),
        "highlightEndLine": anchor_end or anchor_start or (req_end or req_start or None),
        "truncated": truncated,
        "nextStartLine": (actual_end + 1) if (truncated and has_more_lines) else None,
    }


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "probe"
    raw_b64 = ""
    if len(sys.argv) > 2 and sys.argv[2]:
        raw_b64 = sys.argv[2]
    elif "_INLINE_ARGS_B64" in globals() and globals().get("_INLINE_ARGS_B64"):
        raw_b64 = str(globals().get("_INLINE_ARGS_B64"))
    args = {}
    if raw_b64:
        try:
            args = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
        except Exception:
            args = {}
    if cmd == "probe":
        res = cmd_probe()
    elif cmd == "index":
        res = build_index(args)
    elif cmd == "read":
        res = cmd_read(args)
    elif cmd == "search":
        res = cmd_search(args)
    elif cmd == "read_file":
        res = cmd_read_file(args)
    else:
        res = {"error": "Unknown command: " + cmd}
    out_json = json.dumps(res, ensure_ascii=True, default=str)
    if globals().get("_EMIT_SENTINEL"):
        sys.stdout.write("\n@@CT_JSON@@" + out_json + "\n")
    else:
        sys.stdout.write(out_json)


if __name__ == "__main__":
    main()
`;
