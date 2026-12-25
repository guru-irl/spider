import { CustomMessageComponent, initTheme, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import spiderExtension from "../extension.js";
import { roamArrivalRenderer } from "../roam-arrival-card.js";
import { accentFixtureTheme } from "./fixtures/accent-theme.js";
import { hostUnitPorts, withPiEvents } from "./fixtures/pi-events.js";

const customType = "spider-roam-arrival";
const hubExplanation = "Only the session and Spider context moved. Workspace files stayed on the previous machine.";
const boxExplanation = `${hubExplanation} See the box agent instructions before setting up the workspace.`;
const note = (machine = "box-4", folder = "/work/project", explanation = boxExplanation) =>
  `Moved to ${machine} in ${folder}. ${explanation}`;
const message = (content: Parameters<MessageRenderer>[0]["content"]) => ({
  role: "custom" as const, customType, content, display: true, timestamp: 0,
  details: { moveId: "fixture-move-id", sessionId: "fixture-session-id", epoch: 123456789 },
});
const theme = accentFixtureTheme();
const options = { expanded: false, outputPad: 1, keyText: () => "", keyHint: () => "" };
const render = (content: Parameters<MessageRenderer>[0]["content"], style: "nerd" | "text" = "nerd") =>
  roamArrivalRenderer(() => style)(message(content), options, theme)!;
const plain = (row: string) => stripTerminalSequences(row).replace(/^▌/u, "");
const body = (rows: readonly string[]) => rows.slice(2, -1).map(row => plain(row).trim()).filter(Boolean).join(" ");

it("displays saved roam arrivals using the renderer registered by the host", () => {
  initTheme("dark");
  const renderers = new Map<string, MessageRenderer>();
  const pi = withPiEvents({
    on: () => () => {},
    registerMessageRenderer: (name: string, renderer: MessageRenderer) => renderers.set(name, renderer),
  });
  spiderExtension(pi as never, hostUnitPorts);
  expect(renderers.has(customType)).toBe(true);
  const card = new CustomMessageComponent(message(note()), renderers.get(customType));
  const width = 60;
  const before = card.render(width);
  expect(before.map(plain).join("\n")).toContain("moved");
  expect(card.handleMouse({ type: "click", button: "left", x: 5, y: 2, width, height: before.length,
    screenX: 5, screenY: 2, shift: false, alt: false, ctrl: false })).toBeUndefined();
  card.setExpanded(true);
  expect(card.render(width)).toEqual(before);
});

describe("roam arrival card", () => {
  it.each([
    ["hub", "hub.invalid", hubExplanation, "text", "◆"],
    ["box", "box-4", boxExplanation, "nerd", "\uF090"],
    ["separate folder", "box-4", `${hubExplanation} The destination folder may be empty or contain different files. See the box agent instructions before setting up the workspace.`, "nerd", "\uF090"],
  ] as const)("shows the %s destination and the verbatim dimmed explanation", (_role, machine, explanation, style, glyph) => {
    const folder = "/work/project";
    const rows = render(note(machine, folder, explanation), style).render(60);
    expect(plain(rows[1])).toContain(`${glyph}  moved   ${machine}  ${folder}`);
    expect(rows[1]).toContain(`\x1b[3m\x1b[7m ${machine} `);
    expect(rows[1]).toContain(theme.fg("dim", folder));
    expect(body(rows)).toBe(explanation);
    for (const row of rows.slice(3, -1)) {
      expect(plain(row)).toMatch(/^ {4}\S/u);
      expect(row).toContain(theme.fg("dim", plain(row).trim()));
    }
    expect(rows.join("\n")).not.toMatch(/fixture-move-id|fixture-session-id|123456789|moveId|sessionId|epoch/u);
  });

  it.each([
    ["old hub", hubExplanation],
    ["old box", boxExplanation],
    ["new hub", `${hubExplanation} Open questions do not move with you. Run ask list and post again any question you still need answered.`],
    ["new box", `${boxExplanation} Open questions do not move with you. Run ask list and post again any question you still need answered.`],
  ])("shows the structured card for the %s note", (_kind, explanation) => {
    const rows = render(note("destination", "/work/project", explanation)).render(60);
    expect(plain(rows[1])).toContain("moved   destination  /work/project");
    expect(body(rows)).toBe(explanation);
  });

  it.each([60, 120])("keeps the machine pill and the path tail at %i columns", width => {
    const folder = `/${"directory/".repeat(14)}project`;
    const heading = plain(render(note("box-4", folder)).render(width)[1]);
    expect(heading.trimEnd()).toMatch(/moved   box-4  ….*\/project$/u);
    expect(heading).not.toContain(folder);
  });

  it.each(["/work/space in folder/repo.v2", "C:\\work\\space in folder\\repo.v2", "\\\\example.invalid\\work\\repo.v2"])(
    "uses the whole path %s when it fits", folder => {
      const rows = render(note("box-4", folder)).render(120);
      expect(plain(rows[1])).toContain(`box-4  ${folder}`);
      expect(body(rows)).toBe(boxExplanation);
    });

  it.each([20, 24, 40, 60])("keeps the card within %i columns and paints the body across to the right edge", width => {
    const rows = render(note()).render(width);
    expect(rows.every(row => visibleWidth(row) === width)).toBe(true);
    expect(body(rows)).toBe(boxExplanation);
    const bg = theme.getBgAnsi("customMessageBg");
    for (const row of rows.slice(2, -1)) {
      const gutter = theme.fg("dim", "▌");
      expect(row.startsWith(gutter)).toBe(true);
      const fill = row.slice(gutter.length);
      expect(fill.startsWith(bg)).toBe(true);
      expect(fill.endsWith("\x1b[49m")).toBe(true);
      expect(fill.slice(bg.length, -5)).not.toMatch(/\x1b\[(?:0|49|48;[^m]*)m/u);
      expect(visibleWidth(fill)).toBe(width - 1);
    }
  });

  it("returns no rows at nonpositive widths and fits a one-cell viewport", () => {
    const card = render("界 alphabet");
    expect(card.render(0)).toEqual([]);
    expect(card.render(-1)).toEqual([]);
    expect(card.render(1).every(row => visibleWidth(row) <= 1)).toBe(true);
  });

  it("renders each text part of an unstructured note", () => {
    const rows = render([{ type: "text", text: "Manual arrival" }, { type: "text", text: "Read the handoff." }]).render(60);
    expect(plain(rows[1])).toContain("Arrival note");
    expect(rows.slice(3, -1).map(row => plain(row).trim())).toEqual(["Manual arrival", "Read the handoff."]);
  });

  it("recognizes a structured note supplied as text parts", () => {
    const rows = render([{ type: "text", text: note() }]).render(60);
    expect(plain(rows[1])).toContain("moved   box-4");
    expect(body(rows)).toBe(boxExplanation);
  });

  it.each(["", "  \n  "])("renders a heading for an empty or whitespace-only note (%j)", content => {
    const rows = render(content).render(60);
    expect(rows.slice(1, -1).map(row => plain(row).trim())).toEqual(["\uF090  Arrival note"]);
  });

  it.each([
    ["CSI in the machine", note("box-\x1b[31m4"), note()],
    ["OSC in the folder", note("box-4", "/work/\x1b]8;;https://example.invalid\x07project\x1b]8;;\x07"), note()],
    ["C0 and C1 in the folder", note("box-4", "/work/\x00pro\x9b2Jject"), note()],
    ["bidi and line separators in the machine", note("box-\u202e\u20284"), note()],
    ["CSI and OSC in free text", "Manual \x1b[4marrival\x1b[0m\x1b]0;ignored\x07.", "Manual arrival."],
  ])("strips %s and keeps the note unstructured", (_case, input, expected) => {
    const rows = render(input).render(120);
    expect(plain(rows[1])).toContain("Arrival note");
    expect(body(rows)).toBe(expected);
    expect(rows.join("").replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\p{Cc}\u2028\u2029\u202e]/u);
  });

  it("skips structured parsing above 4 KB and renders as an arrival note", () => {
    const longFolder = "/" + "segment/".repeat(600) + "project";
    const oversized = note("box-4", longFolder);
    expect(oversized.length).toBeGreaterThan(4096);
    const rows = render(oversized).render(120);
    expect(plain(rows[1])).toContain("Arrival note");
    expect(plain(rows[1])).not.toContain("moved");
  });
});
