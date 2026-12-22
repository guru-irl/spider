import { runLedgerUpgradeCli, type UpgradeCliPorts } from "./ledger-upgrade";
import { collectToFile, inspectBundleFile } from "./ledger-upgrade-inventory";

const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?");
type IO = { out(text: string): void; err(text: string): void };

export function runMigrationCommand(argv: readonly string[], io: IO, ports?: UpgradeCliPorts): number {
  if (ports) return runLedgerUpgradeCli(argv, io, ports);
  if (argv[0] === "collect") {
    const use = "Use spider control migrate collect --cohort <name> --sources <file> --out <file> [--format 1|2].\n";
    if (argv.length !== 7 && argv.length !== 9) { io.err(use); return 2; }
    const options = new Map<string, string>();
    for (let i = 1; i < argv.length; i += 2) {
      if (!["--cohort", "--sources", "--out", "--format"].includes(argv[i]) || options.has(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith("--")) { io.err(use); return 2; }
      options.set(argv[i], argv[i + 1]);
    }
    if (!["--cohort", "--sources", "--out"].every(key => options.has(key)) ||
        options.has("--format") && !["1", "2"].includes(options.get("--format")!)) { io.err(use); return 2; }
    try {
      const format = options.get("--format") === "2" ? 2 : 1;
      const result = collectToFile(options.get("--cohort")!, options.get("--sources")!, options.get("--out")!, format);
      io.out(`Collected ${result.files} files with ${result.holds} holds. SHA256 ${result.sha256}\n`);
      return 0;
    } catch (error) {
      io.err(`Collection refused: ${clean(error instanceof Error ? error.message : "unavailable evidence")}\n`);
      return 1;
    }
  }
  if (argv[0] === "inspect" && !argv.includes("--committed-home")) {
    if (argv.length !== 3 || argv[1] !== "--manifest" || !argv[2] || argv[2].startsWith("--")) {
      io.err("Use spider control migrate inspect --manifest <file>.\n"); return 2;
    }
    try {
      io.out(`${JSON.stringify(inspectBundleFile(argv[2]))}\n`);
      return 0;
    } catch (error) {
      io.err(`Inspection refused: ${clean(error instanceof Error ? error.message : "unavailable evidence")}\n`);
      return 1;
    }
  }
  return runLedgerUpgradeCli(argv, io);
}
