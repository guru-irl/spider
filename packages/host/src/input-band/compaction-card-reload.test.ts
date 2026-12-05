import { CompactionSummaryMessageComponent, CustomEditor, InteractiveMode, Theme, initTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { installCompactionCard } from "./compaction-card.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");

it("runs the new compaction receipt renderer under the same patch key", async () => {
  initTheme("dark", false);
  class Summary extends CompactionSummaryMessageComponent {}
  class Mode extends InteractiveMode {}
  const host = { Box, CustomEditor, Markdown, Spacer, Text, CompactionSummaryMessageComponent: Summary, InteractiveMode: Mode };
  const options = { theme: () => theme, iconStyle: () => "text" as const,
    describe: () => ({ billing: () => ({ kind: "known" as const, value: undefined }) }) };
  let card = new Summary({ role: "compactionSummary", summary: "Summary", tokensBefore: 100, timestamp: 0 });
  const plain = () => card.render(80).map(stripTerminalSequences).join("\n");
  const first = installCompactionCard(host, options);
  try { expect(plain()).toContain("◐  compaction"); } finally { first(); }
  const existing = card;
  vi.resetModules();
  vi.doMock("@spider/ui", async load => {
    const ui = await load<typeof import("@spider/ui")>();
    return { ...ui, ACTIVITY_FRAMES: { ...ui.ACTIVITY_FRAMES, text: { ...ui.ACTIVITY_FRAMES.text, working: ["X"] } } };
  });
  try {
    const next = await import("./compaction-card.js");
    // Pi rebuilds transcript components during reload but retains their prototypes.
    card = new Summary({ role: "compactionSummary", summary: "Summary", tokensBefore: 100, timestamp: 0 });
    const stop = next.installCompactionCard(host, options);
    try {
      expect(plain()).toContain("X  compaction");
      expect(existing.render(80).map(stripTerminalSequences).join("\n")).toContain("X  compaction");
    } finally { stop(); }
  } finally { vi.doUnmock("@spider/ui"); vi.resetModules(); }
});
