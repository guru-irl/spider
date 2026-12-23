import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { SPIDER_PARAMETERS, SPIDER_TOOL_INPUT } from "../extension.js";

const examples: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
  context: [{}, {}],
  search: [{ query: "guide" }, { query: "guide", kinds: ["content", "memory"], limit: 5, scope: "repo" }],
  remember: [{ content: "Keep the guide current", category: "convention", justification: "This helps future work in this repository." }, { content: "Keep the guide current", justification: "This helps future work in this repository.", category: "convention", scope: "repo", link: "https://example.org" }],
  recall: [{ query: "guide" }, { query: "guide", category: "convention", scope: "repo", limit: 5 }],
  exec: [{ language: "shell", code: "pwd" }, { language: "shell", code: "pwd", timeout: 1000, background: true }],
  exec_file: [{ path: "/project/script.sh" }, { path: "/project/script.sh", language: "shell", timeout: 1000 }],
  batch: [{ commands: [{ language: "shell", code: "pwd" }] }, { commands: [{ language: "shell", code: "pwd", timeout: 1000 }, { language: "shell", code: "ls" }] }],
  index: [{ path: "/project/guide.md" }, { path: "/project/guide.md", source: "guide" }],
  fetch: [{ url: "https://example.org" }, { requests: [{ url: "https://example.org", source: "guide" }], ttl: 1000, force: true }],
  run: [{ agent: "worker", task: "Check the guide" }, { tasks: [{ agent: "worker", name: "guide-check", task: "Check the guide", context: "fresh", count: 1 }], concurrency: 1 }],
  kill: [{ id: "all" }, { id: "run-id" }],
  ledger: [{ op: "list" }, { op: "add", goal: "Publish a guide", doneWhen: "The guide is published", next: "Write the guide", steps: ["Check the link"], operationId: "add-guide" }],
  skill: [{ op: "list" }, { op: "view", name: "writing-plans" }],
  import: [{ session: "/project/session.jsonl" }, { sessions: ["/project/session.jsonl"], sourceMode: "pi", commit: false }],
  message: [{ to: "worker", message: "Check the guide" }, { to: "worker", message: "Check the guide", kind: "message", timeoutMs: 1000 }],
  notify: [{}, { message: "Notice" }],
  control: [{ command: "doctor" }, { command: "config", op: "get", key: "model", scope: "repo" }],
  loop: [{}, { name: "check", interval: "5m", prompt: "Check the build" }],
  schedule: [{ delaySeconds: 60, prompt: "Check the build" }, { name: "check", delaySeconds: 120, prompt: "Check the build", reason: "Wait for the build" }],
  ask: [{ op: "list" }, { op: "post", title: "Choose a format", why: "The output format determines how readers use the guide.", question: "Which format?", options: [{ label: "Text", effect: "Write a plain text guide." }, { label: "HTML", effect: "Write a web page instead." }], waiting: true }],
  status: [{ op: "view" }, { op: "view", version: 1 }],
  report: [{ op: "post", title: "Guide", path: "/project/guide.md" }, { op: "post", title: "Guide", path: "/project/guide.md" }],
};

describe("documented tool arguments", () => {
  it("validates every literal JSON call in tracked Markdown", () => {
    const files = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { encoding: "utf8" }).split("\0").filter(Boolean);
    const tool = { name: "spider", description: "", parameters: SPIDER_PARAMETERS } as unknown as Parameters<typeof validateToolArguments>[0];
    let checked = 0;
    for (const file of files) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const start = line.search(/\{\s*"action"\s*:/);
        if (start < 0) continue;
        let depth = 0, quoted = false, escaped = false, end = -1;
        for (let i = start; i < line.length; i++) {
          const char = line[i];
          if (quoted) {
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') quoted = false;
          } else if (char === '"') quoted = true;
          else if (char === "{") depth++;
          else if (char === "}" && --depth === 0) { end = i + 1; break; }
        }
        expect(end, `unterminated example in ${file}`).toBeGreaterThan(start);
        const input = JSON.parse(line.slice(start, end));
        const prepared = SPIDER_TOOL_INPUT.prepareArguments(input);
        const call: ToolCall = { type: "toolCall", id: "call", name: "spider", arguments: prepared as ToolCall["arguments"] };
        expect(validateToolArguments(tool, call), file).toEqual(input);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
  it("tells callers that meaning matches can change repo recall ordering", () => {
    const description = SPIDER_PARAMETERS.properties.query.description;
    expect(description).toMatch(/meaning.*reorder/i);
    expect(description).not.toMatch(/ranks all-word matches first/i);
  });
  it("covers each action in the registered schema", () => {
    expect(Object.keys(examples).sort()).toEqual([...(SPIDER_PARAMETERS.properties.action.enum ?? [])].sort());
  });
  for (const [action, cases] of Object.entries(examples)) {
    it.each(cases.map((args, index) => [index ? "full" : "minimal", args] as const))("validates %s " + action, (_kind, args) => {
      const input = { action, ...args };
      const prepared = SPIDER_TOOL_INPUT.prepareArguments(input);
      const tool = { name: "spider", description: "", parameters: SPIDER_PARAMETERS } as unknown as Parameters<typeof validateToolArguments>[0];
      const call: ToolCall = { type: "toolCall", id: "call", name: "spider", arguments: prepared as ToolCall["arguments"] };
      expect(validateToolArguments(tool, call)).toEqual(input);
    });
  }
});
