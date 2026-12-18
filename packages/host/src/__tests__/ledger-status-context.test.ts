import type { Db } from "@spider/db-core";
import type { SessionId } from "../../../herdr/src/contracts.js";
import { readNotifications } from "../notifications/store";
import { expect, it } from "vitest";
import { fixture, add, sessionId } from "./ledger-parent-fixture";

const overview = { kind: "overview", text: "Verification is pending", unresolvedReviewCount: 0 };
const view = { action: "status", op: "view" } as const;

function section(db: Db) {
  // The fixture has added one work item. Its plucked primary key is TEXT NOT NULL.
  const id = db.prepare("SELECT id FROM ledger_work").pluck().get() as string;
  return { kind: "section", id, sourceRevision: 1, text: "Check delivery", referenceIds: [] };
}
const notices = (db: Db) => readNotifications(db, sessionId as SessionId, Date.now());

it("prepares registered status arguments before Pi validates and executes them", async () => {
  const f = fixture();
  await f.start();
  expect(f.tool.prepareArguments).toBeTypeOf("function");
  expect((await f.executePrepared(add, "ship")).details.rows).toHaveLength(1);
  const workSection = section(f.db);
  const direct = { action: "status", op: "set", ownerRevision: 1, parts: [overview, workSection] };
  expect(await f.executePrepared(direct, "write")).toMatchObject({ details: { requested: true } });
  const latest = await f.executePrepared({ ...view, version: 1 });
  expect(latest.content[0].text).toContain(overview.text);
  expect(latest.content[0].text).toContain(workSection.text);
  expect(latest.details.rows[0].info).toMatchObject({ version: 1 });
  expect(latest.details.rows[1].id).toBe(workSection.id);
  const committed = () => ({
    causes: f.db.prepare("SELECT event_id FROM ledger_report_causes ORDER BY event_id").all(),
    publications: f.db.prepare("SELECT version, headline FROM ledger_publications ORDER BY version").all(),
    pending: f.db.prepare("SELECT * FROM ledger_pending").all(),
    notices: notices(f.db),
    changes: f.opened[0].prepare("SELECT total_changes()").pluck().get(),
  });
  const before = committed();
  expect(before.causes).toContainEqual({ event_id: "status:write" });
  expect(before.publications).toEqual([{ version: 1, headline: overview.text }]);
  await expect(f.executePrepared({ ...view, version: null }, "invalid")).rejects.toThrow(/Validation failed/);
  expect(committed()).toEqual(before);
  expect(await f.executePrepared({ ...view, version: 1 })).toEqual(latest);
});
