import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import roamEntries from "../../../../../../scripts/roam-entries.json" with { type: "json" };

export function createFixtureRoam(checkout: string): void {
  const directory = join(checkout, "dist/roam");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // The bundle check compares this pin with the manifest that createFixtureHerdr copies from the repo.
  const pin = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { devDependencies: Record<string, string> }).devDependencies["@earendil-works/pi-coding-agent"];
  for (const mode of Object.keys(roamEntries)) {
    if (mode === "cli") continue;
    const body = mode === "cli-main" ? `const runningPi = ${JSON.stringify(`spider-box-pi-pin:${pin}`)}.slice(18);\nexport {};\n` : "export {};\n";
    writeFileSync(join(directory, `${mode}.mjs`), `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
  }
  writeFileSync(join(directory, "cli.mjs"), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.length === 5 && args[0] === "--global-root" && args[2] === "roam" && args[3] === "intercom" && (args[4] === "exchange" || args[4] === "revoke-local")) {
  await import("./intercom-helper.mjs");
} else {
  await import("./cli-main.mjs");
}
`, { mode: 0o700 });
}
