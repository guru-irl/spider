import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

try {
  const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
  if (!isAbsolute(root)) throw new Error("invalid root");
  const { upgradeUsage } = await import("../dist/extension.js");
  const result = upgradeUsage(join(root, "usage.db"));
  console.log(JSON.stringify(result));
  if (result.status === "failed") process.exitCode = 1;
} catch {
  console.error(JSON.stringify({ status: "failed", reason: "command-unavailable" }));
  process.exitCode = 1;
}
