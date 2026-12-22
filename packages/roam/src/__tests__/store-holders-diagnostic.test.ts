import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { expect, it, onTestFinished, vi } from "vitest";
import { productionHolders } from "../store-holders";

it.each([
  { input: "  -2xF9  \n", expected: "holder-scan-invalid:uid=-29:bytes=5" },
  { input: `${"1".repeat(130)}private-2\n`, expected: `holder-scan-invalid:uid=${"1".repeat(120)}:bytes=139` },
])("reports invalid process UID data without exposing other bytes", ({ input, expected }) => {
  const row = `22 ${input.trim()} S Mon Jan  1 00:00:00 2024\n`;
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation((() => ({
    pid: 1, output: [null, row, ""], stdout: row, stderr: "", status: 0, signal: null,
  })) as unknown as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(() => productionHolders([], { platform: "darwin" })).toThrow(expected);
});
