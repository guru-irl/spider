import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Host-derived scope. Include the operation and selectors in canonical filters. */
export interface CursorScope {
  reader: string;
  project: string;
  authority: string;
  filters: string;
  revision: number;
}

export interface Position {
  sortKey: string;
  id: string;
  /** Zero means after this row. Otherwise resume this field at the scalar offset. */
  offset: number;
}

export interface Cursors {
  seal(position: Position): string;
  open(token: string): Position | { error: string };
}

const nonceBytes = 12;
const tagBytes = 16;

/** Keep one binder per host lifetime. Restarting invalidates outstanding cursors. */
export function createCursors(): (scope: CursorScope) => Cursors {
  const key = randomBytes(32);
  return ({ reader, project, authority, filters, revision }) => {
    const scope = Buffer.from(JSON.stringify([reader, project, authority, filters, revision]));
    return {
      seal({ sortKey, id, offset }) {
        const nonce = randomBytes(nonceBytes);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(scope);
        const body = cipher.update(JSON.stringify({ sortKey, id, offset }), "utf8");
        return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64url");
      },
      open(token) {
        const invalid = { error: "Refresh the results and try again." };
        // A usable token fits twice in the reply. Reject noncanonical base64url too.
        if (typeof token !== "string" || token.length > 4096) return invalid;
        const bytes = Buffer.from(token, "base64url");
        if (bytes.length <= nonceBytes + tagBytes || bytes.toString("base64url") !== token) return invalid;
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, nonceBytes));
        decipher.setAAD(scope);
        decipher.setAuthTag(bytes.subarray(-tagBytes));
        try {
          const body = decipher.update(bytes.subarray(nonceBytes, -tagBytes));
          decipher.final();
          // Only this binder produces authenticated positions.
          return JSON.parse(body.toString("utf8")) as Position;
        } catch {
          return invalid;
        }
      },
    };
  };
}
