import { freshBoxBorn, HUB } from "./relocate-box-origin-linked-fixture";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

function snapshot(roots: string[]): string[] {
  const rows: string[] = [];
  function visit(path: string) {
    const stat = lstatSync(path); rows.push(`${path}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}`);
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
    else if (stat.isFile()) rows.push(createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  for (const root of roots) visit(root);
  return rows;
}

it("does not write any Mac fixture files during a fresh-folder check", async () => {
  const { f, id } = await freshBoxBorn();
  const mac = join(f.f.root, HUB), roots = [mac, join(f.f.root, "sessions")];
  const before = snapshot(roots);
  const checked = await f.hub.services.relocateCheck!({ sessionId: id, destinationMachine: HUB });
  expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true, value: { folder: join(mac, "workspaces", "box-new") } });
  expect(snapshot(roots)).toEqual(before);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
}, 90_000);
