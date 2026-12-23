import { expect, it } from "vitest";
import { PlainDocument } from "./fixtures/plain-dom.js";
import { renderTable } from "../web/tables.js";

it("period-independent empty tables do not imply a selected time window", () => {
  const doc = new PlainDocument();
  const table = renderTable(doc.asDocument(), { caption: "Loaded rate versions", columns: ["Version"], rows: [] });
  expect(table.textContent).toContain("No rows recorded"); expect(table.textContent).not.toContain("for this period");
});
