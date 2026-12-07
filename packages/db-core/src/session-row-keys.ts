export const SESSION_ROW_KEYS = {
  decisions: "number",
  status_reports: "version",
  status_pull_requests: "key",
} as const;

export type SessionRowEntity = keyof typeof SESSION_ROW_KEYS;
export const SESSION_ROW_ENTITIES = Object.keys(SESSION_ROW_KEYS) as readonly SessionRowEntity[];
export const SESSION_ROW_KEY_COLUMN = "roam_key";

export function isSessionRowEntity(entity: string): entity is SessionRowEntity {
  return Object.hasOwn(SESSION_ROW_KEYS, entity);
}

export function sessionRowKeyColumn(entity: SessionRowEntity): string {
  return `${SESSION_ROW_KEY_COLUMN} TEXT GENERATED ALWAYS AS (session_id || '/' || ${SESSION_ROW_KEYS[entity]}) VIRTUAL NOT NULL`;
}

export function sessionRowKeyIndex(entity: SessionRowEntity): string {
  return `idx_${entity}_roam_key`;
}
