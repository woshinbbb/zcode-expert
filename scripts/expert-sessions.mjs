// Read-only helpers for session titles and recent-session discovery.
// workbench.visibleSessions() only exposes sessionId/workspace/focus flags, so titles
// are read from ZCode's local SQLite session table. The extension view still works
// without titles (it falls back to a short session id), so every read is best effort.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function dbPath(env = process.env) {
  const explicit = env.ZCODE_SESSION_DB_PATH || env.ZCODE_SESSION_DB;
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  return path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
}

let cachedDb = null;
let cachedDbPath = "";
let cachedDbMtime = 0;

function openDb() {
  const p = dbPath();
  let stat = null;
  try {
    stat = require("node:fs").statSync(p);
  } catch {
    return null;
  }
  if (cachedDb && cachedDbPath === p && cachedDbMtime === stat.mtimeMs) return cachedDb;
  try {
    cachedDb?.close?.();
  } catch {
    /* ignore */
  }
  cachedDb = null;
  cachedDbPath = p;
  cachedDbMtime = stat.mtimeMs;
  try {
    const { DatabaseSync } = require("node:sqlite");
    cachedDb = new DatabaseSync(p, { readOnly: true });
    return cachedDb;
  } catch {
    return null;
  }
}

function rowTitle(row) {
  const value = row?.title;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Read titles + workspace info for the given session IDs.
 * Returns a map: sessionId -> {title, directory, timeUpdated, parentId, taskType}.
 */
export function readSessionTitles(sessionIds) {
  const ids = [...new Set((sessionIds || []).map((x) => String(x || "").trim()).filter(Boolean))];
  const out = {};
  if (ids.length === 0) return out;
  const db = openDb();
  if (!db) return out;
  try {
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `select id, title, directory, time_updated, parent_id, task_type, time_archived, time_deleted
         from session where id in (${placeholders})`,
      )
      .all(...ids);
    for (const row of rows || []) {
      const id = String(row.id || "").trim();
      if (!id) continue;
      out[id] = {
        title: rowTitle(row),
        directory: typeof row.directory === "string" ? row.directory : "",
        timeUpdated: Number(row.time_updated) || 0,
        parentId: row.parent_id ? String(row.parent_id) : "",
        taskType: typeof row.task_type === "string" ? row.task_type : "",
        archived: row.time_archived != null,
        deleted: row.time_deleted != null,
      };
    }
  } catch {
    /* schema may vary between ZCode versions */
  }
  return out;
}

/**
 * List recent top-level interactive sessions (used to let users pick sessions for an expert).
 */
export function listRecentSessions(limit = 80) {
  const db = openDb();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        `select id, title, directory, time_updated, parent_id, task_type
         from session
         where time_deleted is null
           and (parent_id is null or parent_id = '')
           and (task_type is null or task_type = 'interactive')
         order by time_updated desc
         limit ?`,
      )
      .all(Math.max(1, Math.min(500, Number(limit) || 80)));
    return (rows || []).map((row) => ({
      sessionId: String(row.id || "").trim(),
      title: rowTitle(row),
      directory: typeof row.directory === "string" ? row.directory : "",
      workspacePath: typeof row.directory === "string" ? row.directory : "",
      focused: false,
      isDraft: false,
      archived: false,
      unlisted: true,
      updatedAt: Number(row.time_updated) || 0,
    }));
  } catch {
    return [];
  }
}

