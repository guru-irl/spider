import { expect, it } from "vitest";
import { checkLinkTopology, readBoxTopology, TOPOLOGY_RECHECK_MS } from "../relocate/intercom-topology";

const HUB = "hub-core";
const OTHER = "other-core";
const UNRELATED = "unrelated-core";

function machine(id: unknown, state = "connected") {
  return { id, name: "box.invalid", host: "box.invalid", session: "default", state, target: "box.invalid", temporary: false, version: "0.1.16", via: false };
}
function check(reply: unknown, hubCoreId = HUB, otherEnrolledCoreIds: ReadonlySet<string> = new Set([OTHER])) {
  return checkLinkTopology({ hubCoreIds: new Set([hubCoreId]), otherEnrolledCoreIds, inventory: readBoxTopology(reply) });
}

it("missing_core_id_blocks_even_an_unrelated_row", async () => {
  const { id: _id, ...anonymous } = machine(UNRELATED, "unreachable");
  const rowsWithAnonymousEntry = { machines: [machine(UNRELATED), anonymous] };
  expect(await check(rowsWithAnonymousEntry)).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("accepts a complete empty inventory and an unrelated core", async () => {
  expect(await check({ machines: [] })).toEqual({ ok: true, warnings: [] });
  expect(await check({ machines: [machine(UNRELATED)] })).toEqual({ ok: true, warnings: [] });
});

it.each(["connecting", "connected", "needs_login", "needs_update", "unreachable"])("blocks a hub core even when its row is %s", async state => {
  expect(await check({ machines: [machine(HUB, state)] })).toEqual({ ok: false, code: "box-route-to-hub", warnings: [] });
});

it.each(["connecting", "connected", "needs_login", "needs_update", "unreachable"])("warns about another enrolled core even when its row is %s", async state => {
  expect(await check({ machines: [machine(OTHER, state)] })).toEqual({ ok: true, warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("uses the complete hub ID set even when an unrelated identity is unknown", async () => {
  const evidence = { hubCoreIds: new Set([HUB, "hub-second", "hub-stopped"]), otherEnrolledCoreIds: new Set([OTHER]),
    inventory: readBoxTopology({ machines: [machine(UNRELATED), machine(OTHER)] }) };
  expect(await checkLinkTopology(evidence)).toMatchObject({ ok: true, warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("blocks a disconnected route to a stopped hub core", async () => {
  expect(await checkLinkTopology({ hubCoreIds: new Set([HUB, "hub-stopped"]), otherEnrolledCoreIds: new Set(),
    inventory: readBoxTopology({ machines: [machine("hub-stopped", "disconnected")] }) }))
    .toMatchObject({ ok: false, code: "box-route-to-hub", warnings: [] });
});

it("blocks a route to a second hub core", async () => {
  expect(await checkLinkTopology({ hubCoreIds: new Set([HUB, "hub-second"]), otherEnrolledCoreIds: new Set(),
    inventory: readBoxTopology({ machines: [machine("hub-second")] }) }))
    .toEqual({ ok: false, code: "box-route-to-hub", warnings: [] });
});

it("reports a hub refusal and other-box warnings independently", async () => {
  const rows = [machine(OTHER, "unreachable"), machine(HUB), machine(OTHER)];
  expect(await check({ machines: rows })).toEqual({ ok: false, code: "box-route-to-hub", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
  expect(await check({ machines: rows.reverse() })).toEqual({ ok: false, code: "box-route-to-hub", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("keeps known warnings when a different row lacks an ID", async () => {
  expect(await check({ machines: [machine(OTHER), { name: "box", state: "unreachable" }, machine(UNRELATED)] }))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
  expect(await check({ machines: [{ name: "box" }, machine(OTHER)] }))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("preserves a confirmed hub route and other-box warning with an incomplete inventory", async () => {
  expect(await check({ machines: [machine(HUB), { name: "box" }, machine(OTHER)] }))
    .toEqual({ ok: false, code: "box-route-to-hub", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("compares only the row ID, never a name, alias, or alternate core field", async () => {
  const unrelated = { ...machine(UNRELATED), name: HUB, host: HUB, target: HUB, coreId: HUB, aliases: [HUB, OTHER] };
  expect(await check({ machines: [unrelated] })).toEqual({ ok: true, warnings: [] });
  expect(await check({ machines: [{ ...unrelated, id: HUB, name: "box" }] }))
    .toEqual({ ok: false, code: "box-route-to-hub", warnings: [] });
  const { id: _id, ...noId } = unrelated;
  expect(await check({ machines: [noId] })).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("does not normalize distinct core IDs", async () => {
  expect(await check({ machines: [machine("HUB-core"), machine("hub-core-extra"), machine("OTHER-core")] }))
    .toEqual({ ok: true, warnings: [] });
});

it("does not consult connection state when a core ID is present", async () => {
  const row = { ...machine(HUB), get state(): never { throw new Error("state was read"); } };
  expect(await check({ machines: [row] })).toEqual({ ok: false, code: "box-route-to-hub", warnings: [] });
});

it("deduplicates and sorts warnings for distinct enrolled cores", async () => {
  const enrolled = new Set(["z-core", "a-core"]);
  expect(await check({ machines: [machine("z-core"), machine("a-core"), machine("z-core")] }, HUB, enrolled)).toEqual({
    ok: true, warnings: [{ code: "box-route-to-box", coreId: "a-core" }, { code: "box-route-to-box", coreId: "z-core" }],
  });
});

it.each([
  ["empty", ""], ["whitespace", "  "], ["padded", " core "], ["null", null], ["number", 42],
  ["object", {}], ["NUL", "core\u0000id"], ["newline", "core\nid"], ["C1 control", "core\u0085id"],
  ["direction control", "core\u202eid"], ["line separator", "core\u2028id"],
  ["unpaired surrogate", "core\ud800id"], ["oversized", "x".repeat(4097)],
])("rejects an invalid %s row ID", async (_label, id) => {
  expect(await check({ machines: [machine(UNRELATED), machine(id)] })).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("does not accept an inherited ID as a machine row ID", async () => {
  const inherited = Object.assign(Object.create({ id: UNRELATED }), { name: "box", state: "connected" });
  expect(await check({ machines: [inherited] })).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("does not treat an inherited machine list or a sparse row as a complete inventory", async () => {
  expect(await check(Object.create({ machines: [] }))).toMatchObject({ ok: false, code: "topology-unavailable" });
  expect(await check({ machines: [machine(UNRELATED), , machine(OTHER)] }))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("retains known warnings when a row ID cannot be read", async () => {
  const unreadable = { get id(): never { throw new Error("unreadable ID"); } };
  expect(await check({ machines: [machine(OTHER), unreadable] }))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it.each([
  ["empty", ""], ["whitespace", "  "], ["padded", " hub-core "], ["NUL", "hub\u0000core"],
  ["non-string", null], ["oversized", "x".repeat(4097)],
])("fails closed when the hub ID is %s", async (_label, id) => {
  expect(await check({ machines: [] }, id as string)).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("fails closed when no hub IDs are known", async () => {
  expect(await checkLinkTopology({ hubCoreIds: new Set(), otherEnrolledCoreIds: new Set(), inventory: readBoxTopology({ machines: [] }) }))
    .toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("keeps known other-box warnings when the hub ID is unavailable", async () => {
  expect(await check({ machines: [machine(OTHER)] }, ""))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it("fails closed when an enrolled core ID is invalid but retains valid warnings", async () => {
  expect(await check({ machines: [machine(OTHER)] }, HUB, new Set([OTHER, ""])))
    .toEqual({ ok: false, code: "topology-unavailable", warnings: [{ code: "box-route-to-box", coreId: OTHER }] });
});

it.each([
  ["malformed JSON", "{broken"],
  ["malformed UTF-8", new Uint8Array([0xff])],
  ["array instead of inventory", []],
  ["null inventory", null],
  ["missing machine list", {}],
  ["non-array machine list", { machines: {} }],
  ["null row", { machines: [null] }],
  ["array row", { machines: [[]] }],
  ["primitive row", { machines: ["box"] }],
])("fails closed for %s", async (_label, reply) => {
  expect(await check(reply)).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("accepts the real JSON envelope as parsed data, text, or UTF-8 bytes", async () => {
  const inventory = { machines: [machine(OTHER)] }, json = JSON.stringify(inventory);
  const expected = { ok: true, warnings: [{ code: "box-route-to-box", coreId: OTHER }] };
  expect(await check(inventory)).toEqual(expected);
  expect(await check(json)).toEqual(expected);
  expect(await check(Buffer.from(json, "utf8"))).toEqual(expected);
});

it("rejects malformed UTF-8 even inside an otherwise valid JSON string", async () => {
  const malformed = Buffer.concat([Buffer.from('{"machines":[{"id":"core-'), Buffer.from([0xff]), Buffer.from('"}]}')]);
  expect(await check(malformed)).toMatchObject({ ok: false, code: "topology-unavailable" });
});

it("fails closed when the inventory provided no bytes", () => {
  const result = checkLinkTopology({ hubCoreIds: new Set([HUB]), otherEnrolledCoreIds: new Set([OTHER]),
    inventory: readBoxTopology(Buffer.alloc(0)) });
  expect(result).toEqual({ ok: false, code: "topology-unavailable", warnings: [] });
});

it("sets the maximum time between checks to one day", () => {
  expect(TOPOLOGY_RECHECK_MS).toBe(86_400_000);
});
