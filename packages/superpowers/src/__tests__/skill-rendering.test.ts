import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";

const skills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills");
const read = (file: string) => readFileSync(path.join(skills, file), "utf8");

it("renders the plan template's run command and expected result separately", () => {
  const md = read("writing-plans/SKILL.md");
  const sample = md.split("````markdown\n### Task N:")[1].split("````")[0];
  const html = marked.parse(sample, { async: false });
  expect(html).toMatch(/Run:.*<\/p>\s*<p>Expected: FAIL/);
});

it("renders the TDD good example as a code block inside its wrapper", () => {
  const md = read("test-driven-development/SKILL.md");
  const example = `<Good>${md.split("<Good>")[1].split("</Good>")[0]}</Good>`;
  expect(marked.parse(example, { async: false })).toContain('<pre><code class="language-typescript">');
});

it("renders separate reasons for not dispatching as a list", () => {
  const md = read("dispatching-parallel-agents/SKILL.md");
  const section = md.split("## When NOT to Use")[1].split("## Real Example")[0];
  const html = marked.parse(section, { async: false });
  expect(html).toMatch(/<li><strong>Related failures:<\/strong>/);
  expect(html.match(/<li>/g)).toHaveLength(4);
});
