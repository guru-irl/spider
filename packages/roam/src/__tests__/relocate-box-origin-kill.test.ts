import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const HUB = "11111111-1111-4111-8111-111111111111", BOX = "22222222-2222-4222-8222-222222222222";
const childFile = fileURLToPath(new URL("./fixtures/relocate-box-origin-kill-child.mjs", import.meta.url));
function child(root: string, point: "after-first-home" | "retry") {
  const proc = spawn(process.execPath, [childFile, root, point], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  onTestFinished(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); });
  return new Promise<{ code: number | null; signal: string | null; messages: unknown[]; stderr: string }>((resolve, reject) => {
    const messages: unknown[] = []; let stderr = "";
    if (!proc.stderr) throw new Error("Missing child stderr");
    proc.stderr.setEncoding("utf8"); proc.stderr.on("data", chunk => { stderr += chunk; });
    proc.on("message", message => { messages.push(message); if (point !== "retry" && (message as { point?: string }).point === point) proc.kill("SIGKILL"); });
    proc.on("error", reject); proc.on("exit", (code, signal) => resolve({ code, signal, messages, stderr }));
  });
}

it("retries safely after a hub process dies with the first home written and the box still live", async () => {
  const root = mkdtempSync(join(tmpdir(), "box-origin-kill-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "state.json"), JSON.stringify({ home: null, owners: [BOX], history: [], unsafe: false, fence: null }));
  const killed = await child(root, "after-first-home");
  expect(killed, killed.stderr).toMatchObject({ signal: "SIGKILL", messages: [{ point: "after-first-home" }] });
  const interrupted = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
  expect(interrupted.home).toMatchObject({ machineId: BOX, epoch: 1, state: "running" });
  expect(interrupted.owners).toEqual([BOX]); expect(interrupted.fence).toBeTruthy(); expect(interrupted.unsafe).toBe(false);
  const retried = await child(root, "retry");
  expect(retried, JSON.stringify(retried)).toMatchObject({ code: 0, signal: null, messages: [{ result: { ok: true, value: { home: { machineId: HUB, state: "running" } } } }] });
  const finished = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
  expect(finished.owners).toEqual([HUB]); expect(finished.unsafe).toBe(false);
  expect(finished.history.every((row: { owners: string[] }) => row.owners.length <= 1)).toBe(true);
}, 90_000);
