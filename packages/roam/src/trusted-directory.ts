import { lstatSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

/** Check from the root down so a later component cannot be replaced by another user.
 * A sticky shared ancestor protects an existing trusted child, not new sidecars. */
export function trustedDirectory(dir: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(dir) || resolve(dir) !== dir) return false;
  const chain = [dir];
  for (let p = dir; dirname(p) !== p;) { p = dirname(p); chain.push(p); }
  for (const path of chain.reverse()) {
    const st = lstatSync(path);
    if (!st.isDirectory() || (st.uid !== 0 && st.uid !== uid) ||
        ((st.mode & 0o022) && (path === dir || !(st.mode & 0o1000)))) return false;
  }
  return true;
}
