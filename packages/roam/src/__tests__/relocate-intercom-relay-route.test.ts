import { expect, it } from "vitest";
import { createIntercomForwardBudget } from "../relocate/intercom-forward-budget";

const ORIGIN = "origin", TARGET = "target", RELAY = "relay", BACKUP = "backup";

it("forwarding budgets cap each origin, each destination and all in-flight deliveries", async () => {
  const { tryReserveDelivery } = createIntercomForwardBudget();
  const first = Array.from({ length: 4 }, () => tryReserveDelivery(ORIGIN, TARGET));
  expect(first).toEqual(Array(4).fill(expect.any(Function)));
  expect(tryReserveDelivery(ORIGIN, RELAY)).toBeNull();
  expect(tryReserveDelivery(RELAY, TARGET)).toBeNull();
  const second = Array.from({ length: 4 }, () => tryReserveDelivery(RELAY, BACKUP));
  expect(second).toEqual(Array(4).fill(expect.any(Function)));
  expect(tryReserveDelivery(BACKUP, RELAY)).toBeNull();
  first[0]!();
  first[0]!();
  expect(tryReserveDelivery(BACKUP, RELAY)).toBeTypeOf("function");
  expect(tryReserveDelivery(BACKUP, RELAY)).toBeNull();
});
