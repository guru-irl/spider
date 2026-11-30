import { afterEach, describe, expect, it } from "vitest";
import { bus, migrate, openDb } from "@spider/db-core";
import { cleanupScratch, scratchDbPath } from "@spider/db-core/testutil";
import { stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";
import { installAgentsUI } from "../agents/agents-ui";
import { agentsHostFixture } from "./fixtures/agents-host";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  cleanupScratch();
});

function setup(count: number) {
  const db = openDb(scratchDbPath(`footer-rows-${count}`));
  migrate(db, "project");
  const insert = db.prepare(`INSERT INTO runs (id, session_id, agent, name, status, step_count, token_count, started_at)
    VALUES (?, 's', 'worker', ?, 'running', 0, 0, ?)`);
  for (let i = 1; i <= count; i++) insert.run(`r${i}`, `agent-${i}`, i);
  const host = agentsHostFixture();
  const dispose = installAgentsUI({}, { ui: host.ui } as never, { db, sessionId: "s", piVersion: "1.2.0" });
  cleanups.push(async () => { dispose(); await host.settle(); host.close(); db.close(); });
  const lines = () => host.ui.widgets.get("spider-agents")?.render(120).map(stripTerminalSequences) ?? [];
  const screen = () => (host.view.tui as TuiAltScreen).getScreenLines().map(stripTerminalSequences);
  const click = async (x: number, y: number) => {
    await host.send(`\x1b[<0;${x + 1};${y + 1}M`);
    await host.send(`\x1b[<0;${x + 1};${y + 1}m`);
  };
  return { db, host, lines, screen, click };
}

describe("agent dock rows", () => {
  it.each([1, 2, 3, 4, 5, 6])("renders exactly one row for %i active agents", count => {
    const { lines } = setup(count);
    const rendered = lines();
    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toContain(count === 1 ? "worker agent-1" : `${count} workers`);
    expect(rendered[0]).not.toContain("more");
  });

  it("opens from the painted summary through Pi's mouse routing and ignores the space after it", async () => {
    const { host, screen, click } = setup(5);
    await host.settle();
    const y = screen().findIndex(line => line.includes("5 workers"));
    expect(y).toBeGreaterThanOrEqual(0);
    await click(80, y);
    expect(host.stack()).toHaveLength(0);
    await click(screen()[y]!.indexOf("5 workers"), y);
    expect(screen().join("\n")).toContain("Agents · 5 running");
    await host.send("\u001b");
    expect(host.focused()).toBe(host.view.editor);
  });

  it("reveals keyboard selection beyond the first page and keeps a neighbour when the viewport shrinks", async () => {
    const { db, host, screen, click } = setup(7);
    await host.settle();
    const y = screen().findIndex(line => line.includes("7 workers"));
    expect(y).toBeGreaterThanOrEqual(0);
    await click(screen()[y]!.indexOf("7 workers"), y);
    host.view.terminal.resize(120, 10);
    await host.settle();
    const selected = () => screen().find(line => line.trimStart().startsWith("▸"));
    expect(selected()).toContain("agent-7");
    expect(screen().join("\n")).not.toContain("agent-1");
    for (let i = 0; i < 6; i++) await host.send("\x1b[B");
    expect(selected()).toContain("agent-1");
    for (const runId of ["r1", "r2", "r3"]) {
      db.prepare("UPDATE runs SET status = 'done', ended_at = ? WHERE id = ?").run(Date.now() - 20_000, runId);
      bus.emit({ sessionId: "s", runId, ts: Date.now(), type: "status" });
    }
    await host.settle();
    expect(selected()).toContain("agent-4");
    expect(screen().join("\n")).toContain("agent-7");
    await host.send("\x1b[A");
    expect(selected()).toContain("agent-5");
  });
});
