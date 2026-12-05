import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

let nodeSqliteModule = undefined; // undefined = not probed yet, null = unavailable
let cachedPythonCmd = undefined;

async function tryLoadNodeSqlite() {
  if (nodeSqliteModule !== undefined) return nodeSqliteModule;
  try {
    const mod = await import('node:sqlite');
    nodeSqliteModule = mod?.DatabaseSync ? mod : null;
  } catch {
    nodeSqliteModule = null;
  }
  return nodeSqliteModule;
}

// Kick off eager probe so synchronous callers know immediately once loaded
const initPromise = tryLoadNodeSqlite();

export async function ensureSqliteReady() {
  await initPromise;
}

function getPythonCmd() {
  if (cachedPythonCmd !== undefined) return cachedPythonCmd;
  for (const cmd of ['python3', 'python']) {
    try {
      execFileSync(cmd, ['-c', 'import sqlite3'], { stdio: 'ignore', timeout: 2500 });
      cachedPythonCmd = cmd;
      return cmd;
    } catch {
      // try next
    }
  }
  cachedPythonCmd = '';
  return '';
}

const PY_QUERY_SCRIPT = [
  'import json, sqlite3, sys',
  'db_path, sql, params_json = sys.argv[1], sys.argv[2], sys.argv[3]',
  'params = json.loads(params_json)',
  'norm = db_path.replace("\\\\", "/")',
  'if len(norm) >= 2 and norm[1] == ":" and not norm.startswith("/"):',
  '    norm = "/" + norm',
  'uri = "file:" + norm.replace("%", "%25").replace("?", "%3F").replace("#", "%23") + "?mode=ro"',
  'conn = sqlite3.connect(uri, uri=True, timeout=2.0)',
  'conn.text_factory = lambda b: b.decode("utf-8", "replace")',
  'conn.row_factory = sqlite3.Row',
  'cur = conn.execute(sql, params)',
  'rows = [dict(r) for r in cur.fetchall()]',
  'conn.close()',
  'sys.stdout.write(json.dumps(rows, ensure_ascii=True, default=str))',
].join('\n');

/**
 * Execute a read-only SQLite query using Node 22.5+ built-in `node:sqlite`,
 * transparently falling back to Python 3 stdlib `sqlite3` on Node 18/20 servers.
 */
export function querySqliteReadOnly(dbPath, sql, params = []) {
  if (!dbPath) return [];
  try {
    fs.accessSync(dbPath, fs.constants.R_OK);
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  if (nodeSqliteModule?.DatabaseSync) {
    let db;
    try {
      db = new nodeSqliteModule.DatabaseSync(dbPath, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 2000;'); } catch {}
      const stmt = db.prepare(sql);
      return params.length ? stmt.all(...params) : stmt.all();
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  const py = getPythonCmd();
  if (!py) {
    throw new Error('Neither node:sqlite (Node >= 22.5) nor python3 sqlite3 is available.');
  }

  const stdout = execFileSync(py, ['-c', PY_QUERY_SCRIPT, dbPath, sql, JSON.stringify(params)], {
    encoding: 'utf8',
    timeout: 8000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout ? JSON.parse(stdout) : [];
}
