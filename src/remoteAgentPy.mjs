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
import subprocess
import sys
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
        uri = "file:" + db_path.replace("?", "%3F").replace("#", "%23") + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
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


def safe_time_ms(val):
    if val is None or val == "":
        return 0
    if isinstance(val, (int, float)):
        if val <= 0:
            return 0
        return int(val * 1000) if val < 1e12 else int(val)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return 0
        if re.match(r"^\d+(\.\d+)?$", s):
            n = float(s)
            return int(n * 1000) if n < 1e12 else int(n)
        m = re.match(
            r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})?(?:\s+[A-Za-z0-9/_+-]+)?$",
            s,
        )
        if m:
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


def read_annotation_title(cid):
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
    if not raw or not isinstance(raw, str):
        return ""
    trimmed = raw.strip()
    if trimmed.startswith("The following is a <SYSTEM_MESSAGE>"):
        return ""
    if re.match(r"^<SYSTEM_MESSAGE>[\s\S]*</SYSTEM_MESSAGE>$", trimmed):
        return ""
    m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", raw)
    text = m.group(1) if m else raw
    for tag in ("ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE", "EPHEMERAL_MESSAGE", "SYSTEM_MESSAGE"):
        text = re.sub(r"<" + tag + r">[\s\S]*?</" + tag + r">", "", text)
    text = re.sub(r"The following is a <SYSTEM_MESSAGE>[\s\S]*$", "", text)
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
    block_tags = (
        "environment_context", "app-context", "INSTRUCTIONS", "user_instructions",
        "permissions", "collaboration_mode", "turn_aborted", "skill",
        "skills_instructions", "system-reminder", "attached_files", "ide_context", "context",
    )
    for tag in block_tags:
        s = re.sub(r"<" + tag + r"\b[^>]*>[\s\S]*?</" + tag + r">", "", s, flags=re.IGNORECASE)
    s = re.sub(u"\ue200[^\ue201]*\ue201", "", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def clean_codex_agent(text):
    if not text or not isinstance(text, str):
        return ""
    s = re.sub(u"\ue200[^\ue201]*\ue201", "", text)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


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
            "hasTranscript": bool(rpath and os.path.isfile(rpath)),
        })
    return projs, threads


def build_index(args):
    inc_arch = bool(args.get("includeArchived"))
    inc_sub = bool(args.get("includeSubagents"))
    label_hints = args.get("projectLabelHints") or {}

    agy_projs, agy_threads = read_agy_threads(inc_arch, inc_sub)
    codex_projs, codex_threads = read_codex_data(inc_arch, inc_sub)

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

    def sorted_roots():
        return sorted(proj_map.values(), key=lambda x: len(x["key"]), reverse=True)

    roots_list = sorted_roots()
    out_threads = []
    for t in agy_threads + codex_threads:
        cp = t.get("projectPath") or ""
        if not cp or (t["source"] == "codex" and is_quick_chat(cp)):
            proj = general
        else:
            proj = None
            for cand in roots_list:
                if is_path_inside(cp, cand["path"]):
                    proj = cand
                    break
            if not proj:
                proj = upsert(cp, t.get("sourceProjectName") or basename_pretty(cp), t["source"]) or general
                roots_list = sorted_roots()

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

    limit = int(args.get("limit") or 200)
    return {
        "projects": projects,
        "threads": out_threads[:limit],
        "stats": {
            "totalProjects": len(projects),
            "sharedProjects": len([p for p in projects if p["key"] != GENERAL_KEY and p["isShared"]]),
            "totalThreads": len(out_threads),
            "agyThreads": len(agy_threads),
            "codexThreads": len(codex_threads),
        },
    }


def read_agy_turns(cid, include_commentary=False):
    full = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript_full.jsonl")
    comp = os.path.join(AGY_APP, "brain", cid, ".system_generated", "logs", "transcript.jsonl")
    chosen = full if os.path.isfile(full) else (comp if os.path.isfile(comp) else "")
    if not chosen:
        return []
    turns = []
    pending_tools = {}
    with open(chosen, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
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
                    turns.append({"index": len(turns), "role": "user", "timestamp": ts, "text": txt})
            elif tp == "PLANNER_RESPONSE":
                tcs = obj.get("tool_calls") or []
                has_tools = isinstance(tcs, list) and len(tcs) > 0
                if has_tools:
                    for tc in tcs:
                        nm = (tc.get("name") if isinstance(tc, dict) else None) or "tool"
                        pending_tools[nm] = pending_tools.get(nm, 0) + 1
                raw_c = obj.get("content")
                txt = raw_c.strip() if isinstance(raw_c, str) else ""
                if txt:
                    phase = "commentary" if has_tools else "final"
                    if not include_commentary and phase == "commentary":
                        continue
                    tools_used = [{"name": k, "count": v} for k, v in pending_tools.items()]
                    pending_tools = {}
                    turns.append({
                        "index": len(turns),
                        "role": "assistant",
                        "phase": phase,
                        "timestamp": ts,
                        "text": txt,
                        "toolsUsed": tools_used,
                    })
    return turns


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
            if bt in ("text", "input_text") and isinstance(b.get("text"), str):
                t = clean_codex_user(b["text"])
                if t:
                    parts.append(t)
            elif bt in ("localImage", "input_image"):
                parts.append("[图片附件]")
    return "\n".join(parts).strip()


def read_codex_turns(tid, include_commentary=False):
    hdb = os.path.join(CODEX_DIR, "thread_history_1.sqlite")
    rows = ro_query(
        hdb,
        "SELECT item_type, item_json, created_at_ms FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal ASC",
        (tid,),
    )
    if rows:
        turns = []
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
                    turns.append({"index": len(turns), "role": "user", "timestamp": ts, "text": txt})
            elif it == "agentMessage":
                txt = clean_codex_agent(item.get("text") or "")
                phase = item.get("phase") or "final"
                if not txt or (not include_commentary and phase == "commentary"):
                    continue
                tools_used = [{"name": k, "count": v} for k, v in pending_tools.items()]
                pending_tools = {}
                turns.append({
                    "index": len(turns),
                    "role": "assistant",
                    "phase": phase,
                    "timestamp": ts,
                    "text": txt,
                    "toolsUsed": tools_used,
                })
            elif it == "plan":
                txt = clean_codex_agent(item.get("text") or "")
                if txt:
                    turns.append({"index": len(turns), "role": "assistant", "phase": "plan", "timestamp": ts, "text": txt, "toolsUsed": []})
            elif it == "commandExecution":
                pending_tools["shell"] = pending_tools.get("shell", 0) + 1
            elif it == "fileChange":
                pending_tools["file_edit"] = pending_tools.get("file_edit", 0) + 1
            elif it == "webSearch":
                pending_tools["web_search"] = pending_tools.get("web_search", 0) + 1
            elif it == "mcpToolCall":
                nm = item.get("tool") or item.get("name") or "mcp"
                pending_tools[nm] = pending_tools.get(nm, 0) + 1
        return turns

    # Fallback: rollout_path from state_5.sqlite
    sdb = os.path.join(CODEX_DIR, "state_5.sqlite")
    trows = ro_query(sdb, "SELECT rollout_path FROM threads WHERE id = ?", (tid,))
    rpath = uri_to_path(trows[0]["rollout_path"]) if trows and trows[0].get("rollout_path") else ""
    if not rpath or not os.path.isfile(rpath):
        return []
    turns = []
    with open(rpath, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            ts = safe_time_ms(obj.get("timestamp"))
            tp = obj.get("type")
            pl = obj.get("payload") or {}
            if tp == "event_msg" and pl.get("type") == "item_completed" and (pl.get("item") or {}).get("type") == "UserMessage":
                txt = extract_codex_user_blocks(pl["item"].get("content"))
                if txt and (not turns or turns[-1]["text"] != txt):
                    turns.append({"index": len(turns), "role": "user", "timestamp": ts, "text": txt})
            elif tp == "response_item" and pl.get("type") == "message" and pl.get("role") == "assistant":
                phase = pl.get("phase") or "final"
                if not include_commentary and phase == "commentary":
                    continue
                parts = [clean_codex_agent(c.get("text") or "") for c in (pl.get("content") or []) if isinstance(c, dict) and c.get("type") == "output_text"]
                txt = "\n".join([x for x in parts if x]).strip()
                if txt and (not turns or turns[-1]["text"] != txt):
                    turns.append({"index": len(turns), "role": "assistant", "phase": phase, "timestamp": ts, "text": txt, "toolsUsed": []})
            elif tp == "event_msg" and pl.get("type") == "task_complete" and pl.get("last_agent_message"):
                txt = clean_codex_agent(str(pl.get("last_agent_message")))
                if txt and (not turns or turns[-1]["text"] != txt):
                    turns.append({"index": len(turns), "role": "assistant", "phase": "final", "timestamp": ts, "text": txt, "toolsUsed": []})
    return turns


def cmd_read(args):
    src = args.get("source")
    tid = args.get("id")
    inc = bool(args.get("includeCommentary"))
    idx = build_index({"includeArchived": True, "includeSubagents": True, "limit": 500, "projectLabelHints": args.get("projectLabelHints") or {}})
    meta = None
    for t in idx["threads"]:
        if t["source"] == src and t["id"] == tid:
            meta = t
            break
    turns = read_agy_turns(tid, inc) if src == "agy" else read_codex_turns(tid, inc)
    return {
        "thread": meta or {"source": src, "id": tid, "title": str(src).upper() + " " + str(tid)[:8], "projectKey": GENERAL_KEY, "projectName": "未知项目", "projectPath": "", "updatedAt": 0},
        "totalTurns": len(turns),
        "turns": turns,
    }


def cmd_search(args):
    query = (args.get("query") or "").strip()
    ql = query.lower()
    src_filter = args.get("source") or "all"
    limit = int(args.get("limit") or 20)
    idx = build_index({"limit": 200, "projectLabelHints": args.get("projectLabelHints") or {}})
    cands = [t for t in idx["threads"] if src_filter == "all" or t["source"] == src_filter]
    matches = []
    seen = set()
    for t in cands:
        hay = (t["title"] + "\n" + (t.get("preview") or "") + "\n" + (t.get("memorySummary") or "")).lower()
        if ql in hay:
            seen.add((t["source"], t["id"]))
            item = dict(t)
            item["matchType"] = "metadata"
            item["snippet"] = t.get("preview") or t["title"]
            matches.append(item)
    scanned = 0
    for t in cands:
        if len(matches) >= limit or scanned >= 25:
            break
        key = (t["source"], t["id"])
        if key in seen:
            continue
        scanned += 1
        turns = read_agy_turns(t["id"], False) if t["source"] == "agy" else read_codex_turns(t["id"], False)
        for turn in turns:
            txt = turn.get("text") or ""
            pos = txt.lower().find(ql)
            if pos >= 0:
                st = max(0, pos - 50)
                en = min(len(txt), pos + len(query) + 110)
                snip = ("…" if st > 0 else "") + re.sub(r"\s+", " ", txt[st:en]) + ("…" if en < len(txt) else "")
                seen.add(key)
                item = dict(t)
                item["matchType"] = "content"
                item["matchedTurnIndex"] = turn["index"]
                item["snippet"] = snip
                matches.append(item)
                break
    return {"threads": matches[:limit], "totalMatching": len(matches)}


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


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "probe"
    args = {}
    if len(sys.argv) > 2 and sys.argv[2]:
        try:
            args = json.loads(base64.b64decode(sys.argv[2]).decode("utf-8"))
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
    else:
        res = {"error": "Unknown command: " + cmd}
    sys.stdout.write(json.dumps(res, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
`;
