import { spawn } from "node:child_process";
import { expect, it } from "vitest";

it("runs the regular build with npm offline", async () => {
  const child = spawn("npm", ["run", "build"], { cwd: process.cwd(), env: { ...process.env, npm_config_offline: "true" } });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  expect(code, output.slice(-5000)).toBe(0);
});
