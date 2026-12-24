import { afterEach, expect, it, vi } from "vitest";
import { CounterPoller } from "./counter.js";
import { createDashboardFixture } from "./__tests__/fixtures/dashboard-ledger.js";

vi.mock("./credential.js", () => ({ readCopilotOAuthToken: () => "fixture" }));
const start = Date.UTC(2026, 9, 3), date = new Date(start).toUTCString();
let f: ReturnType<typeof createDashboardFixture>, poller: CounterPoller;
afterEach(async () => {
  try { await poller?.stop(); } finally { vi.useRealTimers(); f?.close(); }
});

async function poll(headers: Record<string, string>, jump = 0) {
  f = createDashboardFixture(false);
  vi.useFakeTimers({ now: start, toFake: ["Date", "hrtime", "setTimeout", "clearTimeout"] });
  const fetch = vi.fn<typeof globalThis.fetch>(async url => {
    vi.advanceTimersByTime(250);
    const response = new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { credits_used: 7 } } }), { headers });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });
  poller = new CounterPoller({ ledger: f.ledger, authPath: "unused.invalid", isChild: false, enabled: true,
    now: () => Date.now() + (Date.now() > start ? jump : 0), fetch });
  poller.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1]?.cache).toBe("no-store");
  expect(poller.state().latest).toEqual({ ts: start + 250 + jump, creditsUsed: 7,
    raw: { quota_snapshots: { premium_interactions: { credits_used: 7 } } } });
  return f.db.prepare("SELECT uncertainty_ms FROM poll_attempts WHERE state='ok'").pluck().get();
}

it("bounds a successful poll by the provider date, request duration and rounding", async () => {
  expect(await poll({ date })).toBeGreaterThanOrEqual(1250);
});

it.each([{}, { date: "invalid" }, { date: `${date}, ${date}` }, { date: new Date(start - 60000).toUTCString() },
  { date: new Date(start + 60000).toUTCString() }, { date, "x-cache-status": "HIT" },
  { date, age: "0" }, { date, "x-cache": "HIT" }, { date, "cache-status": "proxy; hit" }])(
  "keeps the counter but withholds UTC evidence for %j", async headers => {
    expect(await poll(headers as Record<string, string>)).toBeNull();
  });

it("rejects a wall jump during a successful poll", async () => {
  expect(await poll({ date }, 2000)).toBeNull();
});
