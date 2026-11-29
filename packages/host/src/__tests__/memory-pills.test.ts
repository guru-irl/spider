import { describe, expect, it } from "vitest";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { stripRow } from "../../../ui/src/tool-card-edge";
import { renderSpiderResult } from "../render-result";
import { accentFixtureTheme } from "./fixtures/accent-theme";

const theme = accentFixtureTheme();
const record = (category: string, content: string, link: string | null = null) => ({
  id: 1, uuid: "1", category, content, link, status: "active", source: "user", confidence: null, sessionId: null, createdAt: 0, updatedAt: null,
});
const render = (args: object, details: unknown, expanded = false, iconStyle: "nerd" | "text" = "nerd", width = 90, cardBackground = "toolSuccessBg") =>
  renderSpiderResult({ details, content: [] }, { expanded }, theme, { args, iconStyle, cardBackground }).render(width);
const plain = (row: string) => stripTerminalSequences(row);

describe("memory category cards", () => {
  it("renders coloured, aligned category pills and dims links and match count", () => {
    const categories = ["preference", "convention", "tool-quirk", "failure", "correction", "insight", "unknown"];
    const colors = ["199;146;234", "139;233;253", "255;184;108", "255;110;110", "255;203;107", "80;250;123", "166;166;167"];
    const rows = render({ action: "recall" }, categories.map((c, i) => record(c, `content${i}`, i === 2 ? "https://example.org" : null)));
    expect(rows).toHaveLength(8);
    for (let i = 0; i < categories.length; i++) {
      expect(plain(rows[i])).toContain(`${categories[i]}`);
      expect(rows[i]).toContain(`\x1b[38;2;${colors[i]}m`);
      expect(rows[i]).toMatch(/\x1b\[48;2;\d+;\d+;\d+m/);
      expect(visibleWidth(plain(rows[i]).split(`content${i}`)[0])).toBe(14);
    }
    expect(rows[0]).toContain("\x1b[48;2;56;45;66m");
    expect(rows[2]).toContain("https://example.org");
    expect(rows[7]).toContain("\x1b[38;2;155;155;156m");
    expect(plain(rows[7])).toContain("7 matches");
  });

  it("wraps expanded recall below the content column and truncates collapsed records", () => {
    const content = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh";
    const args = { action: "recall" }, recs = [record("failure", content)];
    const collapsed = render(args, recs, false, "nerd", 36);
    expect(plain(collapsed[0])).toMatch(/…$/);
    const rows = render(args, recs, true, "nerd", 36);
    const body = rows.slice(0, -1).map(plain);
    expect(body.length).toBeGreaterThan(1);
    expect(body[1].startsWith(" ".repeat(14))).toBe(true);
    expect(body.map((s, i) => i ? s.trim() : s.slice(14)).join(" ")).toBe(content);
    expect(rows.every(row => visibleWidth(row) <= 36)).toBe(true);
  });

  it("uses text-style padding instead of powerline caps", () => {
    const rows = render({ action: "recall" }, [record("insight", "value")], false, "text");
    expect(plain(rows[0])).not.toMatch(/[]/);
    expect(plain(rows[0])).toContain(" insight ");
    expect(rows[0]).toContain("\x1b[48;2;");
  });

  it.each([
    ["active", "stored"], ["staged", "staged"], ["rejected", "rejected"],
  ])("renders the %s receipt with pill, scope and outcome", (status, outcome) => {
    const rows = render({ action: "remember" }, { status, category: "preference", scope: "repo", content: "A fact", reason: "useful" });
    expect(plain(rows[0])).toMatch(new RegExp(`preference.*repo.*${outcome}`));
    expect(rows[0]).toContain("\x1b[48;2;56;45;66m");
    expect(plain(rows.join("\n"))).toContain("A fact");
    expect(plain(rows.join("\n"))).toContain("useful");
  });

  it("shows superseded for an active receipt that archived an earlier memory", () => {
    const rows = render({ action: "control", command: "memory", sub: "approve" }, { status: "active", category: "correction", scope: "global", archived: ["id"], message: "stored; archived memory entry (superseded)" });
    expect(plain(rows[0])).toMatch(/correction.*global.*superseded/);
    expect(plain(rows.join("\n"))).toContain("archived memory entry");
  });

  it("uses the same pills in pending control cards and restores the shell background", () => {
    const rows = render({ action: "control", command: "memory", sub: "pending" }, [record("tool-quirk", "Pending fact")]);
    const row = rows.find(row => plain(row).includes("Pending fact"))!;
    expect(plain(row)).toContain("tool-quirk");
    expect(row).toContain("\x1b[38;2;255;184;108m");
    const bg = "\x1b[48;2;16;16;18m";
    const boxed = stripRow(row, bg, 90);
    expect(boxed).toMatch(/\x1b\[49m\x1b\[48;2;16;16;18m/);
  });
});
