import type { Db } from "../db";

// Even an empty table or view can reclaim a retired name.
export function hasRetiredStorageV15(db: Db["raw"]): boolean {
  return !!db.prepare(`SELECT 1 FROM (
    SELECT lower(name) AS object_name FROM main.sqlite_schema
    UNION ALL SELECT lower(name) FROM temp.sqlite_schema
  ) WHERE object_name IN (
    'todos', 'todos_fts', 'idx_todos_uuid', 'idx_todos_session_seq',
    'roam_todos_uuid_fill', 'roam_todos_uuid_fixed',
    'roam_todos_frozen_bi', 'roam_todos_frozen_bu', 'roam_todos_frozen_bd',
    'roam_todos_capture_ai', 'roam_todos_capture_au', 'roam_todos_capture_ad'
  ) OR object_name GLOB 'todos_fts_*' LIMIT 1`).get();
}
