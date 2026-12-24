import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== "--backed-up") {
  console.log("Usage: node usage-upgrade.mjs --backed-up\nStop Spider and back up usage.db and its sidecars first.");
  if (args.length !== 1 || args[0] !== "--help") process.exitCode = 1;
} else {
  try {
    const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
    if (!isAbsolute(root)) throw new Error("invalid root");
    const file = join(root, "usage.db");
    console.error(`Upgrading ${file}`);
    const { upgradeUsage } = await import("../dist/extension.js");
    const result = upgradeUsage(file);
    console.log(JSON.stringify(result));
    if (result.status === "failed") process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ status: "failed", reason: "command-unavailable" }));
    process.exitCode = 1;
  }
}
