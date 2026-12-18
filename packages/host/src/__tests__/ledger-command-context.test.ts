import { commitChange } from "@spider/ledger";
import { expect, it, vi } from "vitest";
import { readLedgerFeed } from "../herdr/ledger-feed";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fixture, add, sessionId } from "./ledger-parent-fixture";

const esc = "\x1b";

it("opens one live Ledger from Pi and Herdr and revokes both the view and feed grant", async () => {
  const f = fixture(15, false, true);
  await f.start();
  expect([...f.commands.keys()]).not.toContain("todos");
  const command = f.commands.get("ledger")!;
  await command.handler("", { ...f.ctx, cwd: "elsewhere" });
  expect(f.text()).toBe("");
  const opened = command.handler("", f.ctx);
  commitChange(f.db, f.owner, { ...add, operationId: "new" });
  vi.advanceTimersByTime(2000);
  expect(f.text()).toContain("Ship");
  f.text(esc);
  await opened;
  const view = f.herdr.views.ledger.handler("", f.ctx as unknown as ExtensionContext);
  expect(f.text()).toContain("Ship");
  const resolve = f.herdr.dataSource!.resolveRunDb;
  const owner = { sessionId, cwd: f.ctx.cwd } as Parameters<typeof resolve>[0];
  const history = resolve(owner);
  expect(history.ledgerOwner).toEqual(f.owner);
  const feed = readLedgerFeed(history.db, owner.sessionId, history.ledgerOwner, Date.now(), (_, text) => text);
  expect(feed.ledger).toMatchObject({ ready: true, active: 1 });
  expect(resolve({ ...owner, cwd: "another" }).ledgerOwner).toBeNull();
  f.gate.kind = "blocked";
  expect(resolve(owner).ledgerOwner).toBeNull();
  expect(f.text()).not.toContain("Ship");
  f.text(esc);
  await view;
});
