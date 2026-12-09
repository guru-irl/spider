import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { BACKGROUND_SUPERVISOR_SOURCE, readManifestSafe } from "../background-job";

it("records birth identities for the live supervisor and command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "job-identity-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, "job.json"), script = join(dir, "supervisor.cjs");
  writeFileSync(manifest, JSON.stringify({ schema: 1, id: "fixture", cwd: dir, ownerSessionId: "fixture-session", windowsHide: true,
    startedAt: new Date().toISOString(), argv: [process.execPath, "-e", 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'] }));
  writeFileSync(script, BACKGROUND_SUPERVISOR_SOURCE);
  const supervisor = spawn(process.execPath, [script, dir, dir], { stdio: ["pipe", "ignore", "ignore"] });
  let closeWatch = () => {};
  onTestFinished(async () => {
    closeWatch();
    supervisor.stdin?.end();
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill();
    if (supervisor.exitCode === null && supervisor.signalCode === null) await once(supervisor, "close");
  });
  const record = await new Promise<NonNullable<ReturnType<typeof readManifestSafe>>>(resolve => {
    const check = () => { const current = readManifestSafe(manifest); if (current?.childPid) { closeWatch(); resolve(current); } };
    const watcher = watch(dir, check);
    // On macOS, watch registration can miss an immediate write; re-read as well.
    const timer = setInterval(check, 250);
    closeWatch = () => { watcher.close(); clearInterval(timer); };
    check();
  });
  expect(record.supervisorPid).toBe(supervisor.pid);
  expect(record.supervisorStartIdentity).toBe(processStartIdentity(supervisor.pid!));
  expect(record.childStartIdentity).toBe(processStartIdentity(record.childPid!));
  expect(record.supervisorStartIdentity).toBeTruthy();
  expect(record.childStartIdentity).toBeTruthy();
  supervisor.stdin!.end();
  const [code] = await once(supervisor, "close");
  expect(code).toBe(0);
});
