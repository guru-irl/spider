import { describe, expect, it } from "vitest";
import { DockItems } from "../agents/dock-items";

function item(fields: Record<string, unknown> = {}) {
  const dock = new DockItems();
  dock.update({ key: "mail", text: "mail", ...fields });
  return dock;
}

describe("dock items", () => {
  it("strips escape sequences and controls and collapses whitespace", () => {
    const dock = item({
      text: " \x1b[31mmail\x1b[0m\x1b[?25l\x1b]0;title\x07\x1bPignored\x1b\\\n\t 3\x00 unread\x7f ",
      short: " \x9b31m3\x9b0m\t\t unread\u202e ",
    });
    expect(dock.snapshot()[0]).toMatchObject({ text: "mail 3 unread", short: "3 unread" });
  });

  it("cuts full and short text at display-cell limits with an ellipsis", () => {
    const dock = item({ text: "界".repeat(21) + ".", short: "界".repeat(9) + "." });
    expect(dock.snapshot()[0]).toMatchObject({ text: "界".repeat(19) + "…", short: "界".repeat(7) + "…" });
  });

  it.each(["ab", "界", " ", "\x1b[32m*", "\u0301"])("drops the invalid icon %j", icon => {
    expect(item({ icon }).snapshot()[0]?.icon).toBeUndefined();
  });

  it("keeps a single one-cell grapheme with a combining mark", () => {
    expect(item({ icon: "e\u0301" }).snapshot()[0]?.icon).toBe("e\u0301");
  });

  it("uses muted for an invalid colour and accepts a fixed hex colour", () => {
    expect(item({ color: "toolTitle" }).snapshot()[0]?.color).toBe("muted");
    expect(item({ color: "#82aaff" }).snapshot()[0]?.color).toBe("#82aaff");
  });

  it.each([null, "\t \x1b[0m"])("removes an existing item when the new text is %j", text => {
    const dock = item();
    expect(dock.update({ key: "mail", text })).toBe(true);
    expect(dock.snapshot()).toEqual([]);
    expect(dock.update({ key: "mail", text })).toBe(false);
  });

  it("ignores malformed items instead of replacing existing items", () => {
    const dock = item();
    for (const payload of [null, "mail", [], { key: "", text: "x" }, { key: "a".repeat(65), text: "x" }, { key: "mail", text: 1 }]) {
      expect(dock.update(payload)).toBe(false);
    }
    expect(dock.snapshot().map(value => value.text)).toEqual(["mail"]);
  });

  it("limits the dock to four items, but permits updates and fills freed slots", () => {
    const dock = new DockItems();
    for (const key of ["a", "b", "c", "d"]) expect(dock.update({ key, text: key })).toBe(true);
    expect(dock.update({ key: "e", text: "e", order: -1 })).toBe(false);
    expect(dock.update({ key: "d", text: "updated" })).toBe(true);
    expect(dock.snapshot().map(value => value.text)).toEqual(["a", "b", "c", "updated"]);
    dock.update({ key: "b", text: null });
    expect(dock.update({ key: "e", text: "e" })).toBe(true);
    expect(dock.snapshot().map(value => value.key)).toEqual(["a", "c", "d", "e"]);
  });

  it("sorts by finite order, then by key", () => {
    const dock = new DockItems();
    for (const [key, order] of [["z", 2], ["b", undefined], ["a", Infinity], ["first", -0.5]] as const) {
      dock.update({ key, text: key, order });
    }
    expect(dock.snapshot().map(value => value.key)).toEqual(["first", "a", "b", "z"]);
  });

  it("compares cleaned fields before reporting a change", () => {
    const dock = item({ icon: "ab", color: "not a colour", short: "  ", order: Infinity });
    expect(dock.update({ key: "mail", text: "\x1b[31m mail \x1b[0m" })).toBe(false);
    expect(dock.update({ key: "mail", text: "mail", icon: "x" })).toBe(true);
  });
});
