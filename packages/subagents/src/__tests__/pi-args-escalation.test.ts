import { describe, it, expect, beforeAll, afterAll, onTestFinished, vi } from "vitest";
import { buildChildSpawnSpec } from "../pi-args";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

let scratchRoot: string;

beforeAll(() => {
  // Use package-relative .spider/scratch (never /tmp)
  const pkgRoot = path.join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  scratchRoot = path.join(pkgRoot, ".spider", "scratch", `esc-${process.pid}`);
  fs.mkdirSync(scratchRoot, { recursive: true });
});

afterAll(() => {
  // Clean up test scratch
  if (scratchRoot) {
    try {
      fs.rmSync(scratchRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

const base = {
  runId: "r1",
  sessionId: "s1",
  agent: "worker",
  task: "do it",
  context: "fresh" as const,
  parentSessionId: "s1",
  childIndex: 0,
  dbPath: "", // Will be set in tests
  scratchRoot: "", // Will be set in tests
};

describe("child escalation instruction", () => {
  it("the composed child system prompt contains the MUST escalate rule (mutation: delete instruction → fails)", () => {
    // The child's system prompt is passed to buildPiArgs as systemPrompt and written
    // to a file under scratchRoot. We need to verify that buildChildSpawnSpec composes
    // a systemPrompt that includes the escalation instruction.
    
    // For now, we'll check that argv contains --append-system-prompt and verify the
    // file content once implementation is done. This test will guide the implementation.
    const spec = buildChildSpawnSpec({ ...base, scratchRoot });
    
    // The argv should contain --append-system-prompt followed by a file path
    const idx = spec.argv.indexOf("--append-system-prompt");
    expect(idx).toBeGreaterThan(-1);
    
    // Read the prompt file to verify it contains the escalation instruction
    const promptPath = spec.argv[idx + 1];
    expect(promptPath).toBeTruthy();
    
    // The prompt file should exist and contain the key phrase "MUST escalate"
    const promptContent = fs.readFileSync(promptPath, "utf8");
    
    // Assert on a stable substring, not the full paragraph
    expect(promptContent).toContain("MUST escalate");
    expect(promptContent).toContain("blocked");
  });

  it("the escalation instruction includes concrete triggers (mutation: delete triggers → fails)", () => {
    const spec = buildChildSpawnSpec({ ...base, scratchRoot });
    const idx = spec.argv.indexOf("--append-system-prompt");
    const promptPath = spec.argv[idx + 1];
    const promptContent = fs.readFileSync(promptPath, "utf8");
    
    // Must include specific escalation triggers
    expect(promptContent).toContain("blocked");
    expect(promptContent).toContain("ambiguous");
    expect(promptContent).toContain("destructive");
  });
});

it.each([
  { version: "1.2.0", mode: "rpc", supervised: true, waits: true },
  { version: "1.2.0", mode: "rpc", supervised: false, waits: false },
  { version: "1.2.0", mode: "print", supervised: true, waits: false },
  { version: "0.85.0", mode: "rpc", supervised: true, waits: false },
] as const)("wait instructions respect effective mode ($version / $mode / supervised=$supervised)", ({ version, mode, supervised, waits }) => {
  const root = fs.mkdtempSync(path.join(scratchRoot, "prompt-"));
  onTestFinished(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
  const binary = path.join(root, "pi");
  fs.writeFileSync(binary, "#!/usr/bin/env node\n", { mode: 0o755 });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version }));
  vi.stubEnv("PI_SUBAGENT_PI_BINARY", binary);
  const options = { ...base, cwd: root, scratchRoot: root, childMode: mode, supervise: supervised };
  const spec = buildChildSpawnSpec(options);
  const expectedMode = version === "0.85.0" ? "print" : mode;
  expect(spec.childMode).toBe(expectedMode);
  const prompt = fs.readFileSync(spec.argv[spec.argv.indexOf("--append-system-prompt") + 1], "utf8");
  const instruction = "After a blocked or question escalation, end your turn and wait. The parent's answer arrives as your next message.";
  if (waits) expect(prompt).toContain(instruction);
  else expect(prompt).not.toContain(instruction);
});
