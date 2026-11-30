import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { stripRow } from "../../../ui/src/tool-card-edge";
import { renderSpiderResult } from "../render-result";
import { accentFixtureTheme } from "./fixtures/accent-theme";

const theme = accentFixtureTheme();
const record = (category: string, content: string, link: string | null = null) => ({
  id: 1, uuid: "1", category, content, link, status: "active", source: "user", confidence: null, sessionId: null, createdAt: 0, updatedAt: null,
});
const render = (args: object, details: unknown, expanded = false, iconStyle: "nerd" | "text" = "nerd", width = 90, cardBackground = "toolSuccessBg", activeTheme = theme) =>
  renderSpiderResult({ details, content: [] }, { expanded }, activeTheme, { args, iconStyle, cardBackground }).render(width);
const plain = (row: string) => stripTerminalSequences(row);

describe("memory category cards", () => {
  it("renders coloured, aligned category pills and dims links and match count", () => {
    const categories = ["preference", "convention", "tool-quirk", "failure", "correction", "insight", "unknown"];
    const colors = ["199;146;234", "139;233;253", "255;184;108", "255;110;110", "255;203;107", "80;250;123", "166;166;167"];
    const rows = render({ action: "recall" }, categories.map((c, i) => record(c, `content${i}`, i === 2 ? "https://example.org" : null)));
    expect(rows).toHaveLength(8);
    for (let i = 0; i < categories.length; i++) {
      expect(plain(rows[i])).toContain(` ${categories[i]} `);
      expect(rows[i]).toContain(`\x1b[48;2;${colors[i]}m`);
      expect(rows[i]).toMatch(/\x1b\[38;2;\d+;\d+;\d+m/);
      expect(rows[i]).toContain(`\x1b[1m\x1b[7m ${categories[i]} \x1b[27m\x1b[22m`);
      expect(visibleWidth(plain(rows[i]).split(`content${i}`)[0])).toBe(16);
    }
    expect(rows[0]).toContain("\x1b[38;2;56;45;66m");
    expect(rows[2]).toContain("\x1b[38;2;155;155;156m (https://example.org)");
    expect(rows[0]).toContain("\x1b[38;2;166;166;167mcontent0");
    expect(rows[7]).toContain("\x1b[38;2;155;155;156m");
    expect(plain(rows[7])).toContain("7 matches");
  });

  it("wraps expanded recall on the card text column and truncates collapsed records", () => {
    const content = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh";
    const args = { action: "recall" }, recs = [record("failure", content)];
    const collapsed = render(args, recs, false, "nerd", 36);
    expect(plain(collapsed[0])).toMatch(/…$/);
    const rows = render(args, recs, true, "nerd", 36);
    const body = rows.slice(0, -1).map(plain);
    expect(body.length).toBeGreaterThan(1);
    expect(body.slice(1).every(row => /^ {4}\S/u.test(row))).toBe(true);
    expect(body.map((s, i) => i ? s.trim() : s.slice(16)).join(" ")).toBe(content);
    expect(rows.every(row => visibleWidth(row) <= 36)).toBe(true);
  });

  it("uses the actual pending and error backgrounds for the tint", () => {
    const data = JSON.parse(readFileSync(new URL("../../../herdr/assets/themes/dracula-plus-glass.json", import.meta.url), "utf8"));
    const colors = Object.fromEntries(Object.entries(data.colors).map(([key, value]) => [key, data.vars[value as string] ?? value]));
    colors.toolPendingBg = "#303030";
    colors.toolErrorBg = "#505050";
    const alt = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
    const pending = render({ action: "recall" }, [record("preference", "value")], false, "nerd", 90, "toolPendingBg", alt)[0];
    const error = render({ action: "recall" }, [record("preference", "value")], false, "nerd", 90, "toolErrorBg", alt)[0];
    expect(pending).toContain("\x1b[38;2;81;70;89m");
    expect(error).toContain("\x1b[38;2;106;95;114m");
  });

  it("keeps explicit content lines aligned and mutes the empty state", () => {
    const rows = render({ action: "recall" }, [record("insight", "first line\nsecond line")], true, "nerd", 50).map(plain);
    expect(rows[1]).toBe("    second line");
    const empty = render({ action: "recall" }, []);
    expect(plain(empty[0])).toContain("(no matches)");
    expect(empty[0]).toContain("\x1b[38;2;166;166;167m");
  });

  it("does not add blank rows after exact-width words at narrow widths", () => {
    const rows = render({ action: "recall" }, [record("convention", "Check the output directory before packaging the release.")], true, "text", 20);
    expect(rows.map(plain).every(row => row.trim().length > 0)).toBe(true);
    expect(plain(rows[0])).toContain(" convention ");
    expect(rows.map(plain).join(" ")).toContain("output");
    expect(rows.every(row => visibleWidth(row) <= 20)).toBe(true);
  });

  it("uses text-style padding instead of powerline caps", () => {
    const rows = render({ action: "recall" }, [record("insight", "value")], false, "text");
    expect(plain(rows[0])).not.toMatch(/[]/);
    expect(plain(rows[0])).toContain(" insight ");
    expect(rows[0]).toContain("\x1b[7m insight \x1b[27m");
  });

  it.each([
    ["active", "stored"], ["staged", "staged"], ["rejected", "rejected"],
  ])("renders the %s receipt with pill, scope and outcome", (status, outcome) => {
    const rows = render({ action: "remember" }, { status, category: "preference", scope: "repo", content: "A fact", reason: "useful" });
    expect(plain(rows[0])).toMatch(new RegExp(`preference.*repo.*${outcome}`));
    expect(rows[0]).toContain("\x1b[38;2;56;45;66m");
    expect(plain(rows.join("\n"))).toContain("A fact");
    expect(plain(rows.join("\n"))).toContain("useful");
  });

  it.each([undefined, "global"] as const)("shows the approval scope from the command (%s)", scope => {
    const args = { action: "control", command: "memory", sub: "approve", scope };
    const rows = render(args, record("preference", "approved fact"));
    expect(plain(rows[0])).toMatch(new RegExp(`preference.*${scope ?? "repo"}.*stored`));
  });

  it("shows superseded for an active receipt that archived an earlier memory", () => {
    const rows = render({ action: "control", command: "memory", sub: "approve" }, { status: "active", category: "correction", scope: "global", archived: ["id"], message: "stored; archived memory entry (superseded)" });
    expect(plain(rows[0])).toMatch(/correction.*global.*superseded/);
    expect(plain(rows.join("\n"))).toContain("archived memory entry");
  });

  it("uses the same pills in pending control cards and restores the shell background", () => {
    const rows = render({ action: "control", command: "memory", sub: "pending" }, [record("tool-quirk", "Pending fact")]);
    const row = rows.find(row => plain(row).includes("Pending fact"))!;
    expect(plain(row)).toContain(" tool-quirk ");
    expect(row).toContain("\x1b[48;2;255;184;108m");
    const bg = "\x1b[48;2;16;16;18m";
    const boxed = stripRow(row, bg, 90);
    expect(boxed).toMatch(/\x1b\[27m\x1b\[22m\x1b\[49m\x1b\[48;2;16;16;18m/);
  });
});
