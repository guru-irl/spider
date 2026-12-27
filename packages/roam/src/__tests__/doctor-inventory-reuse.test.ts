import { expect, it, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { SnapshotFileRequest } from "../diagnostic-snapshot-files";
import { openDiagnosticSnapshot } from "../diagnostic-snapshot";
import { runLocalDoctor } from "../local-diagnostics";

const hooks = vi.hoisted(() => ({
  copies: new Map<string, number>(),
  requests: [] as string[],
  afterCopy: null as null | ((file: string) => void),
}));
vi.mock("../diagnostic-snapshot-process", async importOriginal => {
  const actual = await importOriginal<typeof import("../diagnostic-snapshot-process")>();
  return { snapshotFileRequest(request: SnapshotFileRequest) {
    const result = actual.snapshotFileRequest(request as Extract<SnapshotFileRequest, { kind: "copy" }>);
    hooks.requests.push(request.kind);
    if (request.kind === "copy") {
      hooks.copies.set(request.file, (hooks.copies.get(request.file) ?? 0) + 1);
      hooks.afterCopy?.(request.file);
    }
    return result;
  } };
});

function fixture() {
  const root = mkdtempSync(join(dirname(scratchDbPath("doctor-inventory-reuse")), "doctor-inventory-reuse-"));
  onTestFinished(() => {
    hooks.copies.clear(); hooks.requests.length = 0; hooks.afterCopy = null;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  mkdirSync(join(root, "temp")); vi.stubEnv("TMPDIR", join(root, "temp"));
  const machineId = "00000000-0000-4000-8000-000000000001";
  const global = openDb(join(root, "spider.db"));
  const files = [join(root, "first.db"), join(root, "second.db")];
  migrate(global, "global", { machineId, globalRoot: root });
  for (const [index, file] of files.entries()) {
    const project = openDb(file);
    try {
      migrate(project, "worktree", { machineId, globalRoot: root });
      project.exec("DROP TRIGGER roam_sessions_capture_ai");
    } finally { project.close(); }
    global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
      .run(`project-${index}`, root, file);
  }
  global.close();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  return { root, files };
}

it("inspects each unchanged registered store once and retains its diagnostics", async () => {
  const { root, files } = fixture(), aged = Date.now();
  vi.mocked(Date.now).mockReturnValue(0); // Recent stamps prevent all reuse.
  const withoutReuse = await runLocalDoctor({ root });
  expect(files.map(file => hooks.copies.get(file))).toEqual([2, 2]);
  hooks.copies.clear();
  vi.mocked(Date.now).mockReturnValue(aged);
  const report = await runLocalDoctor({ root });
  expect(report).toEqual(withoutReuse);
  expect(report.diagnostics.filter(row => row.reason.includes("roam_sessions_capture_ai"))).toHaveLength(2);
  expect(files.map(file => hooks.copies.get(file))).toEqual([1, 1]);
});

it.each(["damaged", "deleted"] as const)("reports a registered store %s after its first inspection", async event => {
  const { root, files } = fixture();
  hooks.afterCopy = file => {
    if (file !== files[1]) return;
    hooks.afterCopy = null;
    if (event === "damaged") writeFileSync(files[0], "not sqlite");
    else rmSync(files[0]);
  };
  const report = await runLocalDoctor({ root });
  const prefix = event === "damaged" ? "store-uninspectable:worktree:" : "store-missing:worktree:";
  expect(report.diagnostics).toContainEqual(expect.objectContaining({ reason: expect.stringContaining(prefix) }));
  expect(hooks.copies.get(files[0])).toBe(event === "damaged" ? 2 : 1);
});

it("rechecks an active store whose committed identity changes after inspection", async () => {
  const { root, files } = fixture(), writer = openDb(files[0]);
  try {
    hooks.afterCopy = file => {
      if (file !== files[1]) return;
      hooks.afterCopy = null;
      writer.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run("00000000-0000-4000-8000-000000000002");
    };
    const report = await runLocalDoctor({ root });
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ reason: expect.stringContaining("store-machine-mismatch") }));
    expect(hooks.copies.get(files[0])).toBe(2);
  } finally { writer.close(); }
});

it("starts one reader process for a copy, not a second one for the private copy's own index", async () => {
  const { files } = fixture();
  const writer = openDb(files[0]);
  onTestFinished(() => { if (writer.raw.open) writer.close(); });
  writer.exec("CREATE TABLE late_row(value TEXT); INSERT INTO late_row VALUES ('kept')");
  hooks.requests.length = 0;
  const snapshot = openDiagnosticSnapshot(files[0])!;
  try { expect(snapshot.prepare("SELECT value FROM late_row").get()).toEqual({ value: "kept" }); } finally { snapshot.close(); }
  expect(hooks.requests).toEqual(["copy"]);
});
