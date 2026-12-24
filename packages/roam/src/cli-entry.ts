import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const argv: string[] = process.argv.slice(2);

async function run(): Promise<number> {
  if (argv.length === 5 && argv[0] === "--global-root" && argv[2] === "roam" && argv[3] === "intercom" && (argv[4] === "exchange" || argv[4] === "revoke-local")) {
    // These imports refer to independently built sibling entries.
    // @ts-expect-error The build creates this runtime entry.
    const helper: typeof import("./intercom-helper") = await import("./intercom-helper.mjs");
    return helper.main(argv[1], argv[4]);
  }
  const explicit = argv.length === 5 && argv[0] === "--global-root" && isAbsolute(argv[1]);
  const privateArgs = explicit ? argv.slice(2) : argv;
  if (privateArgs.length === 3 && privateArgs[0] === "roam" && privateArgs[1] === "agent" && privateArgs[2] === "--v0") {
    // @ts-expect-error The build creates this runtime entry.
    const agent: typeof import("../../host/src/roam/agent-main") = await import("./agent-main.mjs");
    return agent.main(explicit ? argv[1] : process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider"), explicit);
  }
  // @ts-expect-error The build creates this runtime entry.
  const cli: typeof import("./cli") = await import("./cli-main.mjs");
  return cli.main(argv, { out: text => process.stdout.write(text), err: text => process.stderr.write(text) });
}
void run().then(code => { process.exitCode = code; }, () => { process.stderr.write("Roaming command failed.\n"); process.exitCode = 1; });
