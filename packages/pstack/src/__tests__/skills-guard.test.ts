import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { pkgRoot, testScratchPath } from "./testutil.js";

const skillsDir = path.join(pkgRoot, "skills");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".spider" || e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

const UPSTREAM_SKILLS = [
  "bro", "how", "ketchup", "ketchup-video", "show-me-your-work", "teach", "technical-writing", "unslop", "why",
  "principle-attack-the-premise", "principle-boundary-discipline", "principle-build-the-lever",
  "principle-encode-lessons-in-structure", "principle-exhaust-the-design-space", "principle-experience-first",
  "principle-explain-the-number", "principle-fix-root-causes", "principle-foundational-thinking",
  "principle-guard-the-context-window", "principle-laziness-protocol", "principle-make-operations-idempotent",
  "principle-migrate-callers-then-delete-legacy-apis", "principle-minimize-reader-load", "principle-model-the-domain",
  "principle-never-block-on-the-human", "principle-outcome-oriented-execution", "principle-prove-it-works",
  "principle-redesign-from-first-principles", "principle-separate-before-serializing-shared-state",
  "principle-sequence-verifiable-units", "principle-subtract-before-you-add",
  "principle-test-behavior-not-implementation", "principle-type-system-discipline",
];

const SHIPPED_SKILLS = [...UPSTREAM_SKILLS, "status-report"];

// pstack skills and agents at the vendored commit that spider does not ship.
const UNSHIPPED_HYPHENATED = [
  "automate-me", "benchmark-checklist", "blast-radius", "create-formal-verification-skill", "create-verification-skill", "figure-it-out", "fix-ci",
  "fix-merge-conflicts", "get-pr-comments", "in-your-own-words", "maintain-verification-skill",
  "maintain-formal-verification-skill", "make-bot-ui", "make-pr-easy-to-review", "no-prose", "no-comments", "poteto-help", "poteto-mode", "setup-pstack",
  "thermo-nuclear-code-quality-review", "thermo-nuclear-review", "typescript-best-practices", "what-did-i-get-done",
  "comment-sicko", "poteto-agent",
];
// Single-word names are ordinary English too, so only flag them when written as a skill reference.
const UNSHIPPED_WORDS = ["architect", "arena", "babysit", "correct", "deslop", "interrogate", "recall", "reflect", "reframe", "sharpen", "statechart", "swarm", "tdd", "thermos", "visualize"];

type Rule = { name: string; pattern: RegExp };
const RULES: Rule[] = [
  { name: "host-dispatch-tool", pattern: /\b(?:Task|Agent|Skill) tool\b|`(?:Task|Agent)`|\b(?:Task|Agent|Skill)\(/ },
  { name: "host-dispatch-option", pattern: /\b(?:generalPurpose|subagent_type|run_in_background|spawn_agent|wait_agent|send_input|close_agent|reasoning_effort)\b|\breadonly\s*:\s*(?:true|false)\b|["`]general-purpose["`]/ },
  { name: "host-control-tool", pattern: /\b(?:AskUserQuestion|TodoWrite|EnterPlanMode|ExitPlanMode|EnterWorktree|WebFetch|WebSearch|ScheduleWakeup|schedule_wakeup)\b/ },
  { name: "host-file-tool", pattern: /\b(?:Bash|Glob|Grep)\b|\b(?:Read|Write|Edit|Bash|Glob|Grep) tool\b|\bUse Read\b/ },
  { name: "host-slash-loop", pattern: /(?:^|[\s`(])\/loop\b/ },
  { name: "host-name-or-path", pattern: /\bClaude\b|\bCLAUDE(?:\.md|_[A-Z0-9_]+)\b|\.claude(?:-plugin)?\/|\bmcp__|\bclaude mcp\b|\b(?:Codex|Copilot|Cursor|Gemini|OpenCode|Antigravity)\b/i },
  { name: "pstack-machinery", pattern: /\bpstack\b|\bpoteto\b|\bmodels\.json\b|tools\/generate\.mjs/i },
  { name: "unshipped-skill", pattern: new RegExp(String.raw`\b(?:${UNSHIPPED_HYPHENATED.join("|")})\b`) },
  { name: "unshipped-skill-ref", pattern: new RegExp(String.raw`(?:\*\*|\x60|\/)(?:${UNSHIPPED_WORDS.join("|")})(?:\*\*|\x60)|\.\.\/(?:${UNSHIPPED_WORDS.join("|")})\/|(?:^|[\s\x60(])\/recall(?=\s)`) },
  { name: "model-name", pattern: /\b(?:opus|sonnet|haiku|codex|gpt-?\d[\w.-]*|o[134](?:-mini)?|gemini|llama|mistral|grok|(?:deepseek|qwen|kimi)[\w.-]*)\b/i },
  { name: "system-temp", pattern: /(?:\/var\/tmp|\/tmp)(?:\/|\b)|\$\{?(?:TMPDIR|TMP|TEMP)\}?(?![A-Za-z0-9_])|\bTMPDIR\b|\bos\.tmpdir\b|%TEMP%|\bmktemp\b|tmpdir\(\)|\/var\/folders\// },
];

function scan(root: string): string[] {
  const hits: string[] = [];
  for (const file of walk(root).sort()) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
      for (const rule of RULES) {
        if (rule.pattern.test(line)) hits.push(`${rel}:${i + 1} [${rule.name}] ${line.trim().slice(0, 200)}`);
      }
    });
  }
  return hits;
}

function frontmatter(md: string): Record<string, string> | null {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith("\"") && v.endsWith("\"")) v = JSON.parse(v) as string;
    out[kv[1]] = v;
  }
  return out;
}

describe("pstack skills: shipped set", () => {
  it("ships the 33 pinned skills and Spider's status-report, each with a SKILL.md", () => {
    expect(UPSTREAM_SKILLS).toHaveLength(33);
    const dirs = fs.readdirSync(skillsDir).filter((n) => fs.statSync(path.join(skillsDir, n)).isDirectory()).sort();
    expect(dirs).toEqual([...SHIPPED_SKILLS].sort());
    for (const name of SHIPPED_SKILLS) expect(fs.existsSync(path.join(skillsDir, name, "SKILL.md")), name).toBe(true);
  });

  it("asks for a short Status overview that names every blocker", () => {
    const text = fs.readFileSync(path.join(skillsDir, "status-report/SKILL.md"), "utf8");
    expect(text).toMatch(/at most three short sentences/i);
    expect(text).toMatch(/never more than 440/i);
    expect(text).toMatch(/name what is waiting for whom and why/i);
    expect(text).toMatch(/what is paused\. Name exactly the part that is paused and give the reason/i);
    expect(text).toMatch(/leave out hashes, run IDs and script names unless the reader needs them/i);
    expect(text).toMatch(/do not all fit, name those that need the reader first and count the rest/i);
    expect(text).toMatch(/`workerResultSinceCheckpoint` is `blocked` is a blocker/i);
    expect(text).toMatch(/say that a pause is due only when `pauseDue` is true/i);
  });

  it("limits the decision audit to this Pi session, even within a shared workspace", () => {
    const trail = fs.readFileSync(path.join(skillsDir, "show-me-your-work/SKILL.md"), "utf8");
    expect(trail).toMatch(/only (?:this|the current) (?:run's |conversation's )?Pi session/i);
    expect(trail).not.toMatch(/search` over sessions/);
  });

  it("reads status and decisions before gathering chat in Ketchup", () => {
    const text = fs.readFileSync(path.join(skillsDir, "ketchup/SKILL.md"), "utf8");
    const gather = text.split("## Gather what changed\n")[1]?.split("\n## ")[0];
    const firstGatherStep = gather?.trim().split("\n\n")[0];
    expect(firstGatherStep).toMatch(/action: "status", op: "view".*action: "ask", op: "list"/);
    expect(gather).toMatch(/if there is no report|if no report/i);
    expect(gather).not.toMatch(/op: "set"/);
  });

  it("keeps each frontmatter name equal to its directory, with a description pi accepts", () => {
    for (const name of SHIPPED_SKILLS) {
      const fm = frontmatter(fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8"));
      expect(fm, name).not.toBeNull();
      expect(fm!.name, name).toBe(name);
      // pi's skill loader caps descriptions at 1024 characters.
      expect(fm!.description?.trim().length ?? 0, name).toBeGreaterThan(0);
      expect(fm!.description.length, name).toBeLessThanOrEqual(1024);
      const manualOnly = name === "ketchup" || name === "ketchup-video";
      expect(Object.keys(fm!).sort(), name).toEqual(manualOnly
        ? ["description", "disable-model-invocation", "name"]
        : ["description", "name"]);
      if (manualOnly) {
        expect(fm!["disable-model-invocation"], name).toBe("true");
        expect(fm!.description, name).toContain(`/skill:${name}`);
      }
    }
  });
});

describe("pstack skills: spider terms only", () => {
  it("has no other hosts' terms, unshipped pstack skills, model names, or system temp paths", () => {
    const hits = scan(skillsDir);
    if (hits.length > 0) throw new Error(`Found ${hits.length} forbidden term(s):\n${hits.join("\n")}`);
  });

  it.each([
    ...["claude", "codex", "copilot", "cursor", "gemini", "opencode", "antigravity"]
      .flatMap(vendor => [vendor, vendor.toUpperCase()].map(term => [`Ask ${term} to do it.`, "host-name-or-path"])),
    ["Read ~/.CLAUDE/projects/x.", "host-name-or-path"],
    ["Set TMPDIR to a scratch directory.", "system-temp"],
    ["Use os.tmpdir as the directory provider.", "system-temp"],
    ["Write under %TEMP%.", "system-temp"],
    ["Use deepseek for this.", "model-name"],
    ["Use qwen for this.", "model-name"],
    ["Use kimi for this.", "model-name"],
    ["Use DeepSeek-V3 for this.", "model-name"],
    ["Use Qwen3 for this.", "model-name"],
    ["Use Kimi-K2 for this.", "model-name"],
    ["Run /recall previous decisions.", "unshipped-skill-ref"],
    ["Use `/visualize` for a chart.", "unshipped-skill-ref"],
    ["See [visualize](../visualize/SKILL.md).", "unshipped-skill-ref"],
  ])("catches the review regression fixture %s", (text, rule) => {
    const root = testScratchPath(`pstack-guard-review-${process.pid}`);
    fs.mkdirSync(root, { recursive: true });
    try {
      fs.writeFileSync(path.join(root, "fixture.md"), text);
      expect(scan(root).some(hit => hit.includes(`[${rule}]`)), `${rule}: ${text}`).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches each forbidden term in a fixture", () => {
    const root = testScratchPath(`pstack-guard-${Date.now()}`);
    fs.mkdirSync(root, { recursive: true });
    try {
      const mutants: [string, string][] = [
        ["Spawn an `Agent` subagent.", "host-dispatch-tool"],
        ["Use the Task tool.", "host-dispatch-tool"],
        ["with subagent_type: \"x\"", "host-dispatch-option"],
        ["Use a generalPurpose agent.", "host-dispatch-option"],
        ["Set readonly: true.", "host-dispatch-option"],
        ["Ask with AskUserQuestion.", "host-control-tool"],
        ["Track it in TodoWrite.", "host-control-tool"],
        ["Fetch it with WebFetch.", "host-control-tool"],
        ["Call ScheduleWakeup.", "host-control-tool"],
        ["Run it in Bash.", "host-file-tool"],
        ["Use Read, Grep, and Glob.", "host-file-tool"],
        ["Run /loop 5m check.", "host-slash-loop"],
        ["Ask Claude to do it.", "host-name-or-path"],
        ["Edit CLAUDE.md.", "host-name-or-path"],
        ["Read ~/.claude/projects/x.", "host-name-or-path"],
        ["On Codex, read this.", "host-name-or-path"],
        ["Run /setup-pstack.", "pstack-machinery"],
        ["See the poteto-mode skill.", "unshipped-skill"],
        ["Use the benchmark-checklist skill.", "unshipped-skill"],
        ["Use the no-prose skill.", "unshipped-skill"],
        ["See [statechart](../statechart/SKILL.md).", "unshipped-skill-ref"],
        ["Run the **sharpen** skill.", "unshipped-skill-ref"],
        ["See [x](../deslop/SKILL.md).", "unshipped-skill-ref"],
        ["Default model: `opus`.", "model-name"],
        ["subagent_type: `general-purpose`", "host-dispatch-option"],
        ["Use gpt-5.1 for this.", "model-name"],
        ["Write to /tmp/x.", "system-temp"],
        ["Use $TMPDIR.", "system-temp"],
        ["mktemp -d", "system-temp"],
      ];
      for (const [text, rule] of mutants) {
        const file = path.join(root, "m.md");
        fs.writeFileSync(file, text);
        expect(scan(root).some((h) => h.includes(`[${rule}]`)), `${rule}: ${text}`).toBe(true);
        fs.unlinkSync(file);
      }
      fs.writeFileSync(path.join(root, "safe.md"), [
        "Dispatch with `spider run` and track work with `spider todo`.",
        "Read the actual error. Correct the log. Recall the rule.",
        "Use the **show-me-your-work** skill and the `how` skill.",
        "Write it under .spider/scratch/decisions.tsv.",
        "Pick a capable model for the reviewer role.",
        "the text caret location",
        "Keep general-purpose mechanism inside.",
      ].join("\n"));
      expect(scan(root)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pstack explanations", () => {
  it("gives one read-only researcher the how brief inline, without a separate template", () => {
    const how = fs.readFileSync(path.join(skillsDir, "how/SKILL.md"), "utf8");
    expect(how).toMatch(/one .*researcher/i);
    expect(how).toContain("spider run");
    expect(how).toContain('agent: "researcher"');
    expect(how).toContain('context: "fresh"');
    expect(how).toMatch(/read-only/i);
    expect(how).toMatch(/senior engineer unfamiliar with this area/);
    expect(how).not.toMatch(/references\/|## (?:Output format|Models)/);
  });

  it("grounds why in the original and later decisions, separating evidence from inference", () => {
    const why = fs.readFileSync(path.join(skillsDir, "why/SKILL.md"), "utf8");
    expect(why).toMatch(/commits and PR discussions.*introduced.*later change/);
    expect(why).toMatch(/cite .*authors.*inferences.*record does not answer/i);
    expect(why).not.toMatch(/spider run|references\/|synthesizer|investigator/i);
  });

  it.each(["how", "why"])("ships %s without obsolete prompt or source guides", (name) => {
    expect(walk(path.join(skillsDir, name))).toEqual([path.join(skillsDir, name, "SKILL.md")]);
  });

  it("does not route to connectors spider cannot reach", () => {
    const whyDir = path.join(skillsDir, "why");
    const connector = /\b(?:MCPs?|Slack|Datadog|Notion|Linear|Sentry|Databricks)\b/;
    const hits = walk(whyDir).flatMap((f) => fs.readFileSync(f, "utf8").split(/\r?\n/)
      .map((line, i) => [line, i] as const).filter(([line]) => connector.test(line))
      .map(([line, i]) => `${path.relative(whyDir, f)}:${i + 1} ${line.trim().slice(0, 160)}`));
    expect(hits).toEqual([]);
  });
});

describe("pstack package: provenance", () => {
  it("UPSTREAM.md lists every shipped skill file, and removed files are absent", () => {
    const rows = [...fs.readFileSync(path.join(pkgRoot, "UPSTREAM.md"), "utf8").matchAll(/^\| `([^`]+)` \| (kept|changed|removed|original) \|/gm)];
    const listed = new Map(rows.map((m) => [m[1], m[2]]));
    for (const file of walk(skillsDir)) {
      const rel = path.relative(skillsDir, file).split(path.sep).join("/");
      if (rel === "status-report/SKILL.md") expect(listed.get(rel)).toBe("original");
      else expect(["kept", "changed"], rel).toContain(listed.get(rel));
    }
    for (const [rel, status] of listed) {
      if (status === "removed") expect(fs.existsSync(path.join(skillsDir, rel)), rel).toBe(false);
    }
  });
});

describe("pstack package: relative links resolve", () => {
  it("every relative markdown link in the package points to an existing file", () => {
    const broken: string[] = [];
    for (const file of walk(pkgRoot).filter((f) => f.endsWith(".md"))) {
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1].split("#")[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        if (!fs.existsSync(path.resolve(path.dirname(file), target))) {
          broken.push(`${path.relative(pkgRoot, file)} -> ${m[1]}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
