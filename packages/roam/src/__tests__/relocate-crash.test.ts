import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const HUB = "11111111-1111-4111-8111-111111111111", BOX = "22222222-2222-4222-8222-222222222222";
const childFile = fileURLToPath(new URL("./fixtures/relocate-crash-child.mjs", import.meta.url));

function child(root: string, point: "after-stop" | "after-commit" | "retry") {
  const process = spawn(globalThis.process.execPath, [childFile, root, point], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  onTestFinished(() => { if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL"); });
  return new Promise<{ code: number | null; signal: string | null; messages: unknown[]; stderr: string }>((resolve, reject) => {
    const messages: unknown[] = [];
    let stderr = "";
    if (!process.stderr) throw new Error("Missing child stderr");
    process.stderr.setEncoding("utf8");
    process.stderr.on("data", chunk => { stderr += chunk; });
    process.on("message", message => {
      messages.push(message);
      if (point !== "retry" && (message as { point?: string }).point === point) process.kill("SIGKILL");
    });
    process.on("error", reject);
    process.on("exit", (code, signal) => resolve({ code, signal, messages, stderr }));
  });
}

it.each(["after-stop", "after-commit"] as const)("recovers a killed hub process %s with one retry", async point => {
  const root = mkdtempSync(join(tmpdir(), "relocate-crash-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = { sessionId: "disposable", machineId: HUB, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 100 };
  writeFileSync(join(root, "state.json"), JSON.stringify({ home, owners: [HUB], history: [], unsafe: false }));
  const killed = await child(root, point);
  expect(killed, killed.stderr).toMatchObject({ signal: "SIGKILL", messages: [{ point }] });
  const interrupted = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
  expect(interrupted.owners).toEqual([]);
  expect(interrupted.unsafe).toBe(false);
  expect(interrupted.home).toMatchObject(point === "after-stop" ? { machineId: HUB, state: "moving" } : { machineId: BOX, state: "running" });
  const retry = await child(root, "retry");
  expect(retry, JSON.stringify(retry)).toMatchObject({ code: 0, signal: null, messages: [{ result: { ok: true, value: { home: { machineId: BOX, state: "running" } } } }] });
  const finished = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
  expect(finished.owners).toEqual([BOX]);
  expect(finished.unsafe).toBe(false);
  expect(finished.history.every((entry: { owners: string[] }) => entry.owners.length <= 1)).toBe(true);
}, 90_000);
