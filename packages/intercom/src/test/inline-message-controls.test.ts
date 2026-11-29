import type { Theme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { it } from "vitest";
import type { Message, SessionInfo } from "../types.js";
import { InlineMessageComponent } from "../ui/inline-message.js";

const theme = { fg: (_: string, text: string) => text };
const from: SessionInfo = { id: "sender", name: "sender", cwd: "/project", model: "fixture", pid: 1, startedAt: 0, lastActivity: 0 };
const message: Message = { id: "message", timestamp: 0, content: { text: "Fixture" } };

it("inline intercom does not pass body controls to the terminal", () => {
  const safe = "First line\nSecond\tline";
  // Inert parameters. Inspect strings in memory; do not write them to a terminal.
  const raw = "First\x1b]52;!;!\x07 line\x1b[99J\x1b\nSecond\x90fixture\x9c\x00\x85\tline";
  for (const collapsed of [false, true]) {
    for (const override of [false, true]) {
      const input = { ...message, content: { text: override ? "Fallback" : raw } };
      const rendered = new InlineMessageComponent(from, input, theme as Theme, undefined, override ? raw : undefined, collapsed).render(120);
      const clean = new InlineMessageComponent(from, { ...message, content: { text: safe } }, theme as Theme, undefined, undefined, collapsed).render(120);
      assert.equal(JSON.stringify(rendered), JSON.stringify(clean));
      assert.equal(input.content.text === (override ? "Fallback" : raw), true);
    }
  }
});
