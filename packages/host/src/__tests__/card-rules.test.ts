import { writeFileSync } from "node:fs";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { cardTitleIcon, icon, type IconStyle } from "@spider/ui";
import { expect, test } from "vitest";
import { cardFixtures } from "./card-fixtures";

const fixtures = cardFixtures();
const styles = ["text", "nerd"] as const satisfies readonly IconStyle[];
type Fixture = ReturnType<typeof cardFixtures>[number];

/** Validate blank rows and markers at their displayed columns. */
function bodyViolations(body: string[], fixture: Pick<Fixture, "name" | "verb" | "groups" | "callDetails" | "itemBoundary" | "taskStarts" | "notification">, style: IconStyle): Array<[string, string]> {
  const failures: Array<[string, string]> = [];
  const statusGlyphs = (["success", "question", "open", "running", "active", "warning", "failure"] as const)
    .flatMap(role => [icon("text", role), icon(style, role)]).map(glyph => glyph.trimEnd());
  const skillView = fixture.name === "skill view" || fixture.name === "skill view paragraphs";
  const numbered = fixture.name === "run chain" || fixture.name === "notification: chain stopped";
  const badge = numbered ? body.map(line => /^( {2,}\d+ {2})\S/u.exec(line)).find(Boolean)?.[1] : undefined;
  const chainColumn = badge?.length ?? 5;
  for (const [i, line] of body.entries()) {
    if (!line) {
      // Skill instructions retain their own paragraph breaks when expanded.
      if (skillView) continue;
      if (i === 0 || i === body.length - 1 || !body[i - 1] || !body[i + 1]) failures.push(["doubled spacer", String(i)]);
      const callGap = fixture.callDetails && i === body.indexOf("");
      const itemGap = fixture.groups > 1 && fixture.itemBoundary?.test(body[i + 1] ?? "");
      if (!callGap && !itemGap && fixture.verb !== "escalation") failures.push(["blank inside item", `${i}: ${body[i + 1] ?? "<end>"}`]);
      continue;
    }
    const marker = line.trimStart();
    const glyphs = [...statusGlyphs, "$", "↳", icon(style, "result").trimEnd(),
      icon(style, "todoPending").trimEnd(), icon(style, "todoDone").trimEnd()];
    const glyph = glyphs.find(g => marker === g || marker.startsWith(`${g} `));
    if (numbered) {
      const rowBadge = /^( {2,}\d+ {2})\S/u.exec(line)?.[1];
      if (rowBadge) {
        if (rowBadge.length !== chainColumn) failures.push(["badge column", line]);
      } else if (glyph) {
        const first = visibleWidth(line.slice(0, line.indexOf(glyph)));
        const gap = marker.slice(glyph.length).match(/^ +/u)?.[0] ?? "";
        if (first !== chainColumn) failures.push(["glyph column", line]);
        if (gap && first + visibleWidth(glyph + gap) !== chainColumn + 3) failures.push(["glyph text column", line]);
      } else if (!/^ {4,}\S/u.test(line)) failures.push(["columns", line]);
      continue;
    }
    const columns = skillView ? /^ {4,}\S/u : /^ {1}(?:\S| {3}\S)/u;
    if (!columns.test(line)) failures.push(["columns", line]);
    const restartAnnotation = fixture.name === "control config list" && marker.startsWith(`${icon(style, "warning")}restart`);
    if (glyph && !restartAnnotation && !skillView) {
      const first = visibleWidth(line.slice(0, line.indexOf(glyph)));
      if (first !== 1) failures.push(["glyph column", line]);
      const gap = marker.slice(glyph.length).match(/^ +/u)?.[0] ?? "";
      if (gap && first + visibleWidth(glyph + gap) !== 4) failures.push(["glyph text column", line]);
    }
  }
  return failures;
}

const galleryPath = process.env.SPIDER_CARD_GALLERY;
if (galleryPath) {
  const sections = styles.flatMap(style => fixtures.map(({ name, render }) =>
    `### ${name} (${style})\n\n${render(90, false, style).map(line => stripTerminalSequences(line).trimEnd()).join("\n")}`,
  ));
  writeFileSync(galleryPath, sections.join("\n\n") + "\n");
}

test("layout checks reject misplaced glyphs and invalid blank rows", () => {
  const single = { name: "probe", verb: "exec", groups: 1, callDetails: false };
  for (const style of styles) {
    for (const glyph of ["✓", icon(style, "warning"), icon(style, "failure")]) {
      expect(bodyViolations([`   ${glyph} misplaced`], single, style)).toContainEqual(["glyph column", `   ${glyph} misplaced`]);
    }
  }
  expect(bodyViolations(["     continuation"], single, "text")).toContainEqual(["columns", "     continuation"]);
  expect(bodyViolations(["    continuation"], single, "nerd")).toEqual([]);
  expect(bodyViolations([" ✓  completed"], { ...single, verb: "run" }, "text")).toEqual([]);
  expect(bodyViolations([" ✓ misplaced"], { ...single, verb: "run" }, "text")).toContainEqual(["glyph text column", " ✓ misplaced"]);
  const chain = { ...single, name: "run chain", verb: "run" };
  expect(bodyViolations(["  1  build", "     ↳  task"], chain, "text")).toEqual([]);
  expect(bodyViolations(["  1  build", " ↳  task"], chain, "text")).toContainEqual(["glyph column", " ↳  task"]);
  expect(bodyViolations(["  1  build", "   2  check"], chain, "text")).toContainEqual(["badge column", "   2  check"]);
  expect(bodyViolations([" item", "", " detail"], single, "text").map(([rule]) => rule)).toContain("blank inside item");
  expect(bodyViolations([" item", "", "", " next"], single, "text").map(([rule]) => rule)).toContain("doubled spacer");
  expect(bodyViolations([" item", ""], single, "text").map(([rule]) => rule)).toContain("doubled spacer");
  const multi = { ...single, groups: 2, itemBoundary: /^ next item/u };
  expect(bodyViolations([" item", "", " next item"], multi, "text")).toEqual([]);
  expect(bodyViolations([" item", "", " ⎿ detail"], multi, "text").map(([rule]) => rule)).toContain("blank inside item");
  expect(bodyViolations([" ⎿ command", "", " ✓  result"], { ...single, callDetails: true }, "text")).toEqual([]);
  expect(bodyViolations([" ⚠ warning", "", "    paragraph"], { ...single, verb: "escalation" }, "text")).toEqual([]);
});

test("the exec prompt and command align with the title in both styles", () => {
  const fixture = fixtures.find(f => f.name === "exec")!;
  for (const style of styles) {
    const [title, detail] = fixture.render(120, false, style).map(stripTerminalSequences);
    expect(detail).not.toContain("└");
    expect(detail.indexOf("$")).toBe(1);
    expect(visibleWidth(title.slice(0, title.indexOf("exec")))).toBe(visibleWidth(detail.slice(0, detail.indexOf("sqlite3"))));
  }
});

test("Nerd Font Ledger receipts distinguish success from a review warning", () => {
  const output = fixtures.find(f => f.name === "ledger add")?.render(120, false, "nerd").map(stripTerminalSequences).join("\n");
  expect(output).toContain("\u{F012C}  L935, revision 1");
  expect(output).toContain("\u{F002A}  Duplicate review skipped: offline");
});

test.each([
  ["ledger list", "fresh build directory."],
  ["search ledger and status", "before publishing the package."],
  ["status view", "before the next upload."],
])("%s wraps the full text on expansion without exposing the cursor", (name, tail) => {
  const fixture = fixtures.find(f => f.name === name);
  expect(fixture).toBeDefined();
  for (const style of styles) {
    const body = (expanded: boolean) => fixture!.render(30, expanded, style).slice(1).map(stripTerminalSequences);
    const compact = body(false);
    const full = body(true);
    expect(full.length).toBeGreaterThan(compact.length);
    expect(compact.map(line => line.trim()).join(" ")).not.toContain(tail);
    expect(full.map(line => line.trim()).join(" ")).toContain(tail);
    for (const rows of [compact, full]) {
      expect(rows.join("").replace(/\s/gu, "")).not.toContain("private-cursor");
      expect(rows.join("\n")).toContain("More available");
    }
  }
});

test("scoped search keeps coverage visible and reserves detail targets for expansion", () => {
  const fixture = fixtures.find(f => f.name === "search ledger and status")!;
  for (const expanded of [false, true]) {
    const text = fixture.render(120, expanded, "text").map(stripTerminalSequences).join("\n");
    expect(text).toContain("Incomplete results.");
    expect(text).toContain("2 results");
    expect(text).toContain("version 2");
    if (expanded) expect(text).toContain("Section: work-935");
    else expect(text).not.toMatch(/work-935|publication-2/u);
  }
});

test("agent roles are italic in run rows and notification titles", () => {
  for (const style of styles) {
    for (const name of ["run single", "notification: run finished", "notification: escalation"]) {
      const output = fixtures.find(f => f.name === name)!.render(120, true, style).join("\n");
      expect(output).toContain("\x1b[3m\x1b[36mworker\x1b[39m\x1b[23m");
    }
  }
});

test.each([
  ["exec detached", "detached", "exit.json"],
  ["exec timeout", "timed out", "exit 1"],
  ["exec signal", "signal SIGTERM", "exec"],
  ["exec stderr", "warning: missing file", "ready"],
  ["run no name", "×  worker ·", "↑"],
  ["run thinking notice", "thinking capped to high", "tia-3"],
  ["message remote refusal", "→ subagent · refused", "owning database"],
  ["message unavailable", "recipient unavailable", "Recipient is unavailable"],
  ["message no reply yet", "no reply yet, delivery unknown", "tia-3"],
  ["kill several", "audit · failed", "Permission denied"],
  ["kill error", "No matching run", "kill"],
  ["remember with message", "Staged; see memory entry", "staged"],
  ["saved todo view", "Release checklist", "No open items"],
  ["ledger incomplete", "Incomplete results.", "No results in available coverage."],
  ["ledger list", "L935 · ongoing", "L936 · next"],
  ["ledger view", "Done when: Manifest matches", "Latest: Build finished"],
  ["ledger deliver", "✓", "L935, revision 3"],
  ["search ledger and status", "Work: work-935", "Report: publication-2"],
  ["status view", "v2 published", "Next: Verify the manifest"],
  ["status history", "newer facts: yes", "Packaging checked"],
  ["status request", "Report requested", "status view"],
  ["control doctor failed", "issues found", "storage: unavailable"],
  ["control models errors", "Invalid model configuration", "gpt-6.2-sol"],
  ["control config errors", "Invalid configuration", "ui.icons"],
  ["control upstream-watch candidates", "Fix packaging", "1 package checked · 1 candidate"],
  ["control upstream-watch marked", "Marked superpowers", "2a8368ee"],
  ["notification: run no name", "✓  worker", "↑  Finished"],
  ["notification: chain stopped", "chain stopped at step 2 of 3", "provider failed"],
  ["notification: organism partial", "partial", "Review timed out"],
  ["notification: organism failed", "failed", "Review failed"],
  ["notification: escalation blocked", "×  blocked", "The rebuild"],
  ["notification: escalation question", "?  question", "The rebuild"],
  ["run paragraph breaks", "Read the logs", "Manifest missing"],
  ["search paragraph breaks", "Check files before upload", "Check the manifest after building"],
  ["loop paragraphs", "Loop check-release", "Next check is scheduled"],
  ["message paragraphs", "Please check the two paths", "Then read the logs"],
  ["remember paragraphs", "Check the output directory", "Then check the manifest"],
  ["recall paragraphs", "Check the output directory", "Then check the manifest"],
  ["ledger paragraphs", "Check the packaging job", "Then read the logs"],
  ["skill view paragraphs", "Use the packaging report", "Check the build output"],
  ["skill distill paragraphs", "Write a short skill", "Include the manifest"],
  ["control memory status paragraphs", "Check the output directory", "Then check the manifest"],
])("fixture %s exercises its branch", (name, first, second) => {
  const fixture = fixtures.find(f => f.name === name);
  expect(fixture).toBeDefined();
  const text = fixture!.render(120, true, "text").map(stripTerminalSequences).join("\n");
  expect(text).toContain(first);
  expect(text).toContain(second);
});

for (const fixture of fixtures) {
  test(`${fixture.name} follows the card rules`, () => {
    // Report the first failing example per rule so a heading failure never masks a gutter failure.
    const failures = new Map<string, string>();
    for (const width of [20, 30, 80, 120]) {
      for (const expanded of [false, true]) {
        for (const style of styles) {
          const layout = `${width} columns, ${style}, ${expanded ? "expanded" : "collapsed"}`;
          const check = (rule: string, passes: boolean, sample?: string) => {
            if (!passes && !failures.has(rule)) failures.set(rule, `${layout}${sample === undefined ? "" : `: ${JSON.stringify(sample)}`}`);
          };
          const rendered = fixture.render(width, expanded, style);
          for (const line of rendered) check("width", visibleWidth(line) <= width, stripTerminalSequences(line));
          const visible = rendered.map(line => stripTerminalSequences(line).trimEnd());
          const plain = fixture.notification ? visible.map((line, i) => i > 0 && i < visible.length - 1 ? line.replace(/^▌/u, "").trimEnd() : line) : visible;
          const titleIndex = fixture.notification ? 1 : plain.findIndex(Boolean);
          // Raw tool fixtures use their own lead cell; notifications get it from the box.
          const title = plain[titleIndex]?.slice(1) ?? "";
          const tool = fixture.name === "notification: command" || fixture.name === "notification: herdr-setup" ? "command" : fixture.verb;
          const titlePrefix = `${cardTitleIcon(style, tool)} ${fixture.verb}`;
          // The full escalation title cannot fit in 20 columns even without its subject.
          if (width >= 30) {
            check("title", title === titlePrefix || title.startsWith(`${titlePrefix} `), title);
            check("title has no spider", !/\bspider\b/iu.test(title), title);
            check("bold command", Boolean(rendered[titleIndex]?.includes(`\x1b[1m${fixture.verb}\x1b[22m`)), title);
          }
          for (const line of rendered) {
            check("no pictographs", !/\p{Extended_Pictographic}/u.test(stripTerminalSequences(line)), stripTerminalSequences(line));
            for (const match of line.matchAll(/\x1b\[3m(.*?)\x1b\[23m/gu)) {
              const italic = stripTerminalSequences(match[1]);
              check("only agent roles italic", /^(worker|reviewer|scout)$/u.test(italic), italic);
            }
          }
          if (fixture.notification) {
            check("half edges", plain[0] === `▖${"▄".repeat(width - 1)}` && plain.at(-1) === `▘${"▀".repeat(width - 1)}`);
            check("title follows top edge", Boolean(title));
          }
          else check("title starts at top", titleIndex === 0, `${titleIndex} blank rows`);
          const afterTitle = plain.slice(titleIndex + 1, fixture.notification ? -1 : undefined);
          if (fixture.notification && afterTitle.length) check("one row after title", afterTitle[0] === "" && Boolean(afterTitle[1]));
          const body = fixture.notification ? afterTitle.slice(1) : afterTitle;
          const skillView = fixture.name === "skill view" || fixture.name === "skill view paragraphs";
          if (skillView) check("skill description gap", body[0] === "" && Boolean(body[1]));
          else if (!fixture.callDetails && !fixture.callOnly && !fixture.notification) check("raw renderer has no shell gap", Boolean(body[0]));
          if (fixture.callDetails) {
            const gap = body.indexOf("");
            check("call separator", fixture.callOnly ? gap === -1 : gap > 0 && Boolean(body[gap + 1]));
            const commandRows = gap === -1 ? body : body.slice(0, gap);
            check("command indent", commandRows[0]?.startsWith(fixture.verb === "exec_file" ? "    " : " $  ") === true, commandRows[0]);
          }
          for (const [rule, sample] of bodyViolations(body, fixture, style)) check(rule, false, sample);
          for (const line of plain) {
            check("no-bar", !line.includes("│"), line);
            check("no-gutter", !line.includes("└"), line);
            for (const id of fixture.runIds) check("no-ids", !line.includes(id) && !line.includes(id.slice(0, 8)), line);
            if (fixture.groups === 1) check("no-single-rule", !line.includes("──"), line);
          }
        }
      }
    }
    expect(Object.fromEntries(failures)).toEqual({});
  });
}
