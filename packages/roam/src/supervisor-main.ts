import { join } from "node:path";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { startV0Supervisor } from "./relocate/runtime";
import { runV0Service } from "./relocate/service";
import { serviceFailure, startServiceOrPark } from "./maintenance-hub";

export async function main(argv: readonly string[], io: { out(text: string): void; err(text: string): void }, options?: {startV0?: typeof startV0Supervisor}): Promise<number> {
  if(argv.length===1 && argv[0]==="--v0") {
    const root=process.env.SPIDER_GLOBAL_ROOT || join(homedir(),".pi","agent","spider");
    try {
      await runV0Service(() => startServiceOrPark(root, () => (options?.startV0 ?? startV0Supervisor)(root), io.err));
      return 0;
    } catch (error) {
      io.err(`The v0 home supervisor could not start. Check the local roaming configuration. ${serviceFailure(error)}\n`); return 1;
    }
  }
  if (argv.length === 1 && ["--help", "-h", "help"].includes(argv[0])) {
    io.out("Usage: spider-roam-supervisor --v0 | --help\nHosts sessions only for an enrolled box with initialized capture and hub-issued intent.\n");
    return 0;
  }
  io.err("Invalid arguments. Run with --help for usage.\n");
  return 2;
}

const isMain = (() => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain) {
  main(process.argv.slice(2), { out: text => process.stdout.write(text), err: text => process.stderr.write(text) })
    .then(code => { process.exitCode = code; }, () => { process.stderr.write("Supervisor failed.\n"); process.exitCode = 1; });
}
