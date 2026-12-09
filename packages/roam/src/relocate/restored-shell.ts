import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { localProcessTree, type SessionProcessTree } from "./local-process";

export interface ShellInspection {
  shell(pid: number, program: string): Promise<string | null>;
  tree(pid: number): Promise<SessionProcessTree>;
}

async function shellIdentity(pid: number, program: string): Promise<string | null> {
  try {
    const identity = processStartIdentity(pid);
    if (!identity) return null;
    const command = execFileSync("/bin/ps", ["-p", String(pid), "-o", "comm="], {encoding:"utf8", timeout:1000}).trim();
    return basename(command).replace(/^-/, "") === program && processStartIdentity(pid) === identity ? identity : null;
  } catch { return null; }
}

export const localShellInspection: ShellInspection = { shell: shellIdentity, tree: localProcessTree };

export function shellProgram(argv: unknown): string | null {
  if (!Array.isArray(argv) || typeof argv[0] !== "string") return null;
  const program = basename(argv[0]).replace(/^-/, "");
  if (!["bash", "zsh", "sh", "fish"].includes(program) || !argv.slice(1).every(arg => ["-i", "-l", "--login", "--noprofile", "--norc"].includes(arg))) return null;
  return program;
}

/** A successful replacement is already running. Cleanup failures cannot turn that launch into a retry. */
export async function removeRestoredShells(input: {
  sessionId: string; replacement: string; coreId: string;
  core(): Promise<string>; invoke(argv: readonly string[]): Promise<unknown>; inspection: ShellInspection;
}): Promise<void> {
  const warn = (address: string, reason: string) => process.stderr.write(`Roaming left terminal ${address}: ${reason}.\n`);
  const detail = async (address: string) => await input.invoke(["get", address, "--json"]) as Record<string, unknown>;
  const listed = await input.invoke(["ls", "--all", "--json", "--label", `spider.session=${input.sessionId}`]) as {terminals?: unknown};
  if (!Array.isArray(listed?.terminals)) return;
  for (const value of listed.terminals) {
    if (!value || typeof value !== "object") continue;
    const summary = value as Record<string, unknown>, address = summary.address;
    if (typeof address !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(address) || address === input.replacement || summary.state !== "live") continue;
    let unkept = false, restoreKeep = false, terminalIdentity: string | undefined;
    try {
      const row = await detail(address), labels = row.labels as Record<string, unknown> | undefined;
      const program = shellProgram(row.argv), pid = row.pid;
      if (row.address !== address || row.state !== "live" || !program || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 ||
          typeof row.identity !== "string" || !row.identity || labels?.["spider.kind"] !== "session" || labels["spider.session"] !== input.sessionId) continue;
      const identity = await input.inspection.shell(pid, program);
      if (!identity || await input.core() !== input.coreId) continue;
      restoreKeep = row.keep === true; terminalIdentity = row.identity;
      await input.invoke(["keep", address, "--off", "--json"]); unkept = true;
      const current = await detail(address);
      if (current.address !== address || current.identity !== row.identity || current.state !== "live" || current.pid !== pid ||
          shellProgram(current.argv) !== program || await input.inspection.shell(pid, program) !== identity || await input.core() !== input.coreId) {
        warn(address, "the shell changed before cleanup");
        continue;
      }
      if ((await input.inspection.tree(pid)).descendants.length || await input.inspection.shell(pid, program) !== identity) {
        warn(address, "the shell has children or changed");
        continue;
      }
      const final = await detail(address), finalLabels = final.labels as Record<string, unknown> | undefined;
      if (final.identity !== row.identity || final.state !== "live" || final.pid !== pid || shellProgram(final.argv) !== program ||
          finalLabels?.["spider.kind"] !== "session" || finalLabels["spider.session"] !== input.sessionId || await input.core() !== input.coreId) {
        warn(address, "the terminal changed before cleanup");
        continue;
      }
      await input.invoke(["kill", address, "--json"]);
      unkept = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const finished = await detail(address);
        if (finished.identity !== row.identity) { warn(address, "terminal identity changed"); break; }
        if (finished.state === "finished") { await input.invoke(["rm", address, "--json"]); break; }
        if (attempt === 9) { warn(address, "the shell has not finished"); break; }
        await delay(50);
      }
    } catch { warn(address, "cleanup could not be completed"); }
    finally {
      if (unkept && restoreKeep) {
        try {
          const current = await detail(address);
          if (current.state === "live" && current.identity === terminalIdentity && await input.core() === input.coreId)
            await input.invoke(["keep", address, "--json"]);
        } catch { warn(address, "its keep setting could not be restored"); }
      }
    }
  }
}
