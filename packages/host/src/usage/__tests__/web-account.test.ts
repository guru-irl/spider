import { afterEach, expect, it, vi } from "vitest";
import { startDashboard } from "../web/app.js";
import { createDashboardClient, DashboardClientError } from "../web/client.js";
import { PlainDocument, button, descendants, elements, settle } from "./fixtures/plain-dom.js";
import { calibrationFixture, envelope, overviewFixture, sessionFixture, sessionsFixture, statusFixture } from "./fixtures/redesign-contract.js";
import type { DashboardClient } from "../web/client.js";

const now = Date.UTC(2030, 3, 15);
const accounts = [{ id: "opaque:a/1", label: "Account A" }, { id: "opaque:b?2", label: "Account B" }, { id: "empty-id", label: "Empty account" }];
type Pending = { path: string; account: string | null; params: URLSearchParams; signal: AbortSignal; resolve(value: unknown): void; reject(error: unknown): void };
function deferred(path: string, params: URLSearchParams, signal: AbortSignal, pending: Pending[]): Promise<never> {
  return new Promise((resolve, reject) => pending.push({ path, account: params.get("account"), params: new URLSearchParams(params), signal, resolve: value => resolve(value as never), reject }));
}
function pick(doc: PlainDocument, label: string): void {
  const select = elements(doc.body, "select")[0];
  expect(select, "missing account picker").toBeDefined();
  const option = select!.children.find(node => node.textContent === label);
  expect(option, `missing option ${label}`).toBeDefined();
  select!.value = option!.value; select!.dispatchEvent(new Event("change"));
}
function pendingFor(pending: Pending[], path: string, account: string): Pending {
  const request = pending.find(item => item.path === path && item.account === account);
  expect(request, `missing ${path} for ${account}`).toBeDefined();
  return request!;
}
afterEach(() => vi.unstubAllGlobals());

it("allows the account options endpoint through the real client without adding a query", async () => {
  const urls: string[] = [];
  const client = createDashboardClient(async input => { urls.push(String(input)); return new Response(JSON.stringify(envelope(accounts))); });
  expect((await client.get<typeof accounts>("/api/accounts", new URLSearchParams(), new AbortController().signal)).data).toEqual(accounts);
  expect(urls).toEqual(["/api/accounts"]);
});

it("shows the account estimate notice only for a selected account", async () => {
  const doc = new PlainDocument();
  const client: DashboardClient = { get(path) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(overviewFixture())) as never;
    if (path === "/api/calibration") return Promise.resolve(envelope(calibrationFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle();
    const notice = () => descendants(doc.body).find(n => n.textContent === "Account split is an estimate.");
    expect(notice()?.hidden ?? true).toBe(true);
    pick(doc, "Account A"); await settle();
    expect(notice()?.hidden).toBe(false);
    button(doc.body, "Calibration & data").click(); await settle();
    expect(notice()?.hidden).toBe(false);
    pick(doc, "Unknown account"); await settle(); expect(notice()?.hidden).toBe(true);
    pick(doc, "All accounts"); await settle(); expect(notice()?.hidden).toBe(true);
  } finally { app.dispose(); }
});

it("switches scope and rejects late status, page, errors and model labels even when abort is ignored", async () => {
  const doc = new PlainDocument(), pending: Pending[] = [], requests: { path: string; params: URLSearchParams }[] = [];
  const observers: { callback: IntersectionObserverCallback; root: Element | Document | null | undefined; disconnected: boolean }[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    record: typeof observers[number];
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) { this.record = { callback, root: options.root, disconnected: false }; observers.push(this.record); }
    observe() {} disconnect() { this.record.disconnected = true; }
  });
  let aOverview = 0;
  const data = (name: string) => {
    const result = overviewFixture(); result.sessions = sessionsFixture({ rows: [{ ...result.sessions.rows[0]!, name }], total: 11, nextOffset: 10 });
    return result;
  };
  const client: DashboardClient = { get(path, params, signal) {
    requests.push({ path, params: new URLSearchParams(params) }); const account = params.get("account");
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (account === accounts[0]!.id && (path === "/api/status" || path === "/api/sessions" || path === "/api/overview" && ++aOverview > 1)) return deferred(path, params, signal, pending);
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture({ lastIngestAt: now }))) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(data(account === accounts[1]!.id ? "B session" : account === accounts[0]!.id ? "A session" : "All session"))) as never;
    if (path === "/api/sessions") return Promise.resolve(envelope(sessionsFixture({ rows: [{ ...sessionsFixture().rows[0]!, name: "B page" }], total: 1 }))) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle();
    const selects = elements(doc.body, "select"); expect(selects).toHaveLength(1);
    const select = selects[0]!; expect(select.getAttribute("aria-label")).toBe("Account");
    expect(select.children.map(option => option.textContent)).toEqual(["All accounts", "Unknown account", "Account A", "Account B", "Empty account"]);
    expect(requests.find(r => r.path === "/api/accounts")!.params.toString()).toBe("");
    expect(requests.find(r => r.path === "/api/overview")!.params.has("account")).toBe(false);
    select.focus(); pick(doc, "Account A"); await settle(); expect(doc.body.textContent).toContain("A session");
    const region = descendants(doc.body).find(n => n.getAttribute("data-scroll") === "sessions-chart");
    const observer = observers.findLast(o => !o.disconnected && o.root === region as unknown as Element)!; observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); await settle();
    const oldPage = pendingFor(pending, "/api/sessions", accounts[0]!.id); expect(oldPage.params.get("offset")).toBe("10");
    void app.refresh(); await settle();
    const oldOverview = pendingFor(pending, "/api/overview", accounts[0]!.id);
    pick(doc, "Account B"); await settle();
    expect(select.value).toBe(select.children.find(option => option.textContent === "Account B")!.value);
    expect(doc.activeElement).toBe(select); expect(doc.body.textContent).toContain("B session");
    button(doc.body, "Runs").click(); await settle();
    const next = requests.filter(r => r.path === "/api/sessions" && r.params.get("account") === accounts[1]!.id).at(-1)!;
    expect(next.params.get("offset")).toBe("0");
    expect(oldPage.signal.aborted).toBe(true); expect(oldOverview.signal.aborted).toBe(true);
    oldPage.resolve(envelope(sessionsFixture({ rows: [{ ...sessionsFixture().rows[0]!, name: "Old-only page" }] })));
    const stale = envelope(data("Old-only overview")); stale.modelNames = { "model-cedar": "Old-only model label" }; oldOverview.resolve(stale);
    const oldStatuses = pending.filter(r => r.path === "/api/status" && r.account === accounts[0]!.id);
    expect(oldStatuses.length).toBeGreaterThanOrEqual(2);
    oldStatuses[0]!.reject(new DashboardClientError("internal")); oldStatuses[1]!.resolve(envelope(statusFixture({ lastIngestAt: 0 })));
    await settle();
    expect(doc.body.textContent).not.toContain("Old-only"); expect(doc.body.textContent).not.toContain("A session");
    expect(descendants(doc.body).find(n => n.className === "freshness")!.getAttribute("data-state")).toBe("fresh");
    expect(requests.filter(r => r.path === "/api/status").at(-1)!.params.get("account")).toBe(accounts[1]!.id);
    pick(doc, "Unknown account"); await settle();
    expect(requests.filter(r => r.path === "/api/status").at(-1)!.params.get("account")).toBe("unknown");
    pick(doc, "All accounts"); await settle();
    expect(requests.filter(r => r.path === "/api/status").at(-1)!.params.has("account")).toBe(false);
  } finally { app.dispose(); }
});

it("keeps scope on Session and Calibration and ignores late replies from the previous account", async () => {
  const doc = new PlainDocument(), pending: Pending[] = [], requests: { path: string; params: URLSearchParams }[] = [];
  const client: DashboardClient = { get(path, params, signal) {
    requests.push({ path, params: new URLSearchParams(params) }); const account = params.get("account");
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture({ lastIngestAt: now }))) as never;
    if ((path.startsWith("/api/session/") || path === "/api/calibration") && account === accounts[0]!.id) return deferred(path, params, signal, pending);
    if (path.startsWith("/api/session/")) return Promise.resolve(envelope(sessionFixture({ name: account === accounts[1]!.id ? "B detail" : "Other detail" }))) as never;
    if (path === "/api/calibration") return Promise.resolve(envelope(calibrationFixture({ source: "synthetic fixture" }))) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(overviewFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, initialRoute: { page: "session", id: "session-garden", unit: "tokens", tz: "UTC" } });
  try {
    await settle(); pick(doc, "Account A"); await settle(); const oldSession = pendingFor(pending, "/api/session/session-garden", accounts[0]!.id);
    pick(doc, "Account B"); await settle(); expect(doc.body.textContent).toContain("B detail");
    const bSession = requests.filter(r => r.path === "/api/session/session-garden" && r.params.get("account") === accounts[1]!.id).at(-1)!;
    expect(bSession.params.has("from")).toBe(false); expect(bSession.params.has("to")).toBe(false);
    oldSession.resolve(envelope(sessionFixture({ name: "Old-only detail" }))); await settle(); expect(doc.body.textContent).not.toContain("Old-only detail");
    button(doc.body, "Calibration & data").click(); await settle(); pick(doc, "Account A"); await settle(); const oldCalibration = pendingFor(pending, "/api/calibration", accounts[0]!.id);
    pick(doc, "Account B"); await settle(); expect(doc.body.textContent).toContain("Calibration & data");
    const old = envelope(calibrationFixture()); old.modelNames = { "model-cedar": "Old-only calibration model" }; oldCalibration.resolve(old); await settle();
    expect(doc.body.textContent).not.toContain("Old-only calibration model");
    expect(requests.filter(r => r.path === "/api/calibration").at(-1)!.params.get("account")).toBe(accounts[1]!.id);
    pick(doc, "Empty account"); await settle(); expect(requests.filter(r => r.path === "/api/calibration").at(-1)!.params.get("account")).toBe("empty-id");
    button(doc.body, "Overview").click(); await settle();
    const overview = requests.filter(r => r.path === "/api/overview").at(-1)!; expect(overview.params.get("account")).toBe("empty-id"); expect(overview.params.get("unit")).toBe("tokens");
  } finally { app.dispose(); }
});

it("does not replace the current picker with a delayed older options response", async () => {
  const doc = new PlainDocument(), pending: Pending[] = []; let optionRequests = 0;
  const client: DashboardClient = { get(path, params, signal) {
    if (path === "/api/accounts") {
      if (++optionRequests === 2) return deferred(path, params, signal, pending);
      return Promise.resolve(envelope(accounts)) as never;
    }
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(overviewFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); pick(doc, "Account A"); await settle(); void app.refresh(); await settle();
    const old = pending.find(item => item.path === "/api/accounts")!; expect(old).toBeDefined();
    pick(doc, "Account B"); await settle();
    old.resolve(envelope([{ id: accounts[0]!.id, label: "Old-only option" }])); await settle();
    const select = elements(doc.body, "select")[0]!;
    expect(select.value).toBe(select.children.find(option => option.textContent === "Account B")!.value);
    expect(select.textContent).not.toContain("Old-only option");
  } finally { app.dispose(); }
});

it("retains the selected account across Back and Forward without placing it in the hash", async () => {
  const doc = new PlainDocument(), win = new EventTarget(), location = { hash: "#/" }, entries = ["#/"], states: unknown[] = [null]; let index = 0;
  const history = {
    get state() { return states[index]; },
    pushState(state: unknown, _unused: string, url: string) { location.hash = url; entries.splice(++index); states.splice(index); entries.push(url); states.push(state); },
    replaceState(state: unknown, _unused: string, url: string) { location.hash = url; entries[index] = url; states[index] = state; },
    back() { if (index) { location.hash = entries[--index]!; win.dispatchEvent(new Event("popstate")); } },
    forward() { if (index + 1 < entries.length) { location.hash = entries[++index]!; win.dispatchEvent(new Event("popstate")); } },
  };
  Object.assign(win, { location, history }); Object.defineProperty(doc, "defaultView", { value: win });
  const requests: { path: string; account: string | null }[] = [];
  const client: DashboardClient = { get(path, params) {
    requests.push({ path, account: params.get("account") });
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    return Promise.resolve(envelope(statusFixture())) as never;
  } };
  const contexts: import("../dashboard-v4-contract.js").DashboardPageContext[] = [];
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = ctx => {
    contexts.push(ctx); const path = ctx.route.page === "session" ? `/api/session/${ctx.route.id}` : `/api/${ctx.route.page}`;
    void ctx.client.get(path, new URLSearchParams(), ctx.signal).catch(() => {});
    return { refresh: async () => {}, dispose() {} };
  };
  const app = startDashboard({ document: doc.asDocument(), now: () => now, client, mounts: { overview: mount, session: mount, calibration: mount } });
  try {
    await settle(); pick(doc, "Account B"); await settle();
    contexts.at(-1)!.navigate({ page: "session", id: "session-garden", unit: "tokens", tz: "UTC" });
    button(doc.body, "Calibration & data").click(); await settle();
    history.back(); await settle(); expect(contexts.at(-1)!.route.page).toBe("session");
    history.back(); await settle(); expect(contexts.at(-1)!.route.page).toBe("overview");
    history.forward(); await settle(); expect(contexts.at(-1)!.route.page).toBe("session");
    history.forward(); await settle(); expect(contexts.at(-1)!.route.page).toBe("calibration");
    expect(requests.filter(r => r.path !== "/api/accounts").slice(-4).map(r => r.account)).toEqual(Array(4).fill(accounts[1]!.id));
    expect(entries.join(" ")).not.toContain(accounts[1]!.id);
  } finally { app.dispose(); }
});

it("an empty account stays scoped and keeps the selected month and unit", async () => {
  const doc = new PlainDocument(), requests: { path: string; params: URLSearchParams }[] = [];
  const initial = overviewFixture().range;
  const month = { ...initial, range: "month" as const, unit: "tokens" as const, buckets: [] };
  const client: DashboardClient = { get(path, params) {
    requests.push({ path, params: new URLSearchParams(params) });
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") {
      const data = overviewFixture(); data.range = { ...month, from: Date.UTC(2030, 3, params.get("account") === "empty-id" ? 5 : 1), to: now };
      if (params.get("account") === "empty-id") {
        data.total = { ...data.total, calls: 0 }; data.selectedTotal = data.total;
        data.buckets = []; data.models = []; data.sessions = sessionsFixture({ rows: [], total: 0, nextOffset: null });
        data.flow = { ...data.flow, models: [], edges: [] };
      }
      return Promise.resolve(envelope(data)) as never;
    }
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, initialRoute: { page: "overview", query: month } });
  try {
    await settle(); pick(doc, "Empty account"); await settle();
    const request = requests.filter(r => r.path === "/api/overview").at(-1)!;
    expect(request.params.get("account")).toBe("empty-id"); expect(request.params.get("range")).toBe("month"); expect(request.params.get("unit")).toBe("tokens");
    expect(doc.body.textContent).toContain("No calls in this range."); expect(doc.body.textContent).not.toContain("Garden tools");
    await app.refresh();
    expect(requests.filter(r => r.path === "/api/overview").at(-1)!.params.get("from")).toBe(String(Date.UTC(2030, 3, 5)));
  } finally { app.dispose(); }
});

it("retains valid buckets and drops obsolete buckets after the scoped month resolves", async () => {
  const doc = new PlainDocument(), requests: { path: string; params: URLSearchParams }[] = [];
  const obsolete = Date.UTC(2030, 3, 2), retained = Date.UTC(2030, 3, 10);
  const month = { ...overviewFixture().range, range: "month" as const, unit: "tokens" as const, buckets: [obsolete, retained] };
  const client: DashboardClient = { get(path, params) {
    requests.push({ path, params: new URLSearchParams(params) });
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") {
      const data = overviewFixture(), b = params.get("account") === accounts[1]!.id;
      data.range = { ...month, from: Date.UTC(2030, 3, b ? 5 : 1), to: now, buckets: b ? [retained] : [obsolete, retained] };
      return Promise.resolve(envelope(data)) as never;
    }
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, initialRoute: { page: "overview", query: month } });
  try {
    await settle(); pick(doc, "Account B"); await settle(); await app.refresh();
    const request = requests.filter(r => r.path === "/api/overview").at(-1)!;
    expect(request.params.get("account")).toBe(accounts[1]!.id); expect(request.params.get("range")).toBe("month");
    expect(request.params.get("from")).toBe(String(Date.UTC(2030, 3, 5))); expect(request.params.get("buckets")).toBe(JSON.stringify([retained]));
  } finally { app.dispose(); }
});

it("does not widen the selected account if a later option list omits it", async () => {
  const doc = new PlainDocument(), scopes: (string | null)[] = []; let optionRequests = 0;
  const client: DashboardClient = { get(path, params) {
    if (path === "/api/accounts") return Promise.resolve(envelope(++optionRequests === 1 ? accounts : [accounts[0]!])) as never;
    scopes.push(params.get("account"));
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(overviewFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); pick(doc, "Account B"); await settle(); await app.refresh(); await settle();
    const select = elements(doc.body, "select")[0]!;
    expect(select.value).toBe(select.children.find(option => option.textContent === "Account B")!.value);
    expect(scopes.slice(-2)).toEqual([accounts[1]!.id, accounts[1]!.id]);
    select.value = "invalid"; select.dispatchEvent(new Event("change"));
    expect(select.value).toBe(select.children.find(option => option.textContent === "Account B")!.value);
    pick(doc, "All accounts"); expect(select.children.some(option => option.textContent === "Account B")).toBe(false);
  } finally { app.dispose(); }
});

it("copies page parameters and fences a late success and error even after returning to an account", async () => {
  const doc = new PlainDocument(), pending: Pending[] = [], seen: { account: string | null; params: URLSearchParams }[] = [];
  const client: DashboardClient = { get(path, params, signal) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") {
      seen.push({ account: params.get("account"), params: new URLSearchParams(params) });
      return deferred(path, params, signal, pending);
    }
    throw new Error(`unexpected ${path}`);
  } };
  const contexts: import("../dashboard-v4-contract.js").DashboardPageContext[] = [];
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = ctx => { contexts.push(ctx); return { refresh: async () => {}, dispose() {} }; };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, mounts: { overview: mount } });
  try {
    await settle(); pick(doc, "Account A"); await settle();
    const old = contexts.at(-1)!, params = new URLSearchParams("range=7d&unit=tokens");
    const success = old.client.get("/api/overview", params, old.signal), failure = old.client.get("/api/overview", params, old.signal);
    const successAssertion = expect(success).rejects.toMatchObject({ name: "AbortError" });
    const failureAssertion = expect(failure).rejects.toMatchObject({ name: "AbortError" });
    expect(params.toString()).toBe("range=7d&unit=tokens");
    expect(seen.map(item => item.account)).toEqual([accounts[0]!.id, accounts[0]!.id]);
    pick(doc, "Account B"); await settle(); pick(doc, "Account A"); await settle();
    pending[0]!.resolve(envelope(overviewFixture())); pending[1]!.reject(new Error("Old-only error"));
    await Promise.all([successAssertion, failureAssertion]);
    expect(params.toString()).toBe("range=7d&unit=tokens");
  } finally { app.dispose(); }
});

it("never adds an account filter to option discovery through a page client", async () => {
  const doc = new PlainDocument(), requests: { path: string; params: URLSearchParams }[] = [];
  const contexts: import("../dashboard-v4-contract.js").DashboardPageContext[] = [];
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = ctx => { contexts.push(ctx); return { refresh: async () => {}, dispose() {} }; };
  const client: DashboardClient = { get(path, params) {
    requests.push({ path, params: new URLSearchParams(params) });
    return Promise.resolve(envelope(path === "/api/accounts" ? accounts : statusFixture())) as never;
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, mounts: { overview: mount } });
  try {
    await settle(); pick(doc, "Account B"); await settle(); const ctx = contexts.at(-1)!;
    await ctx.client.get("/api/accounts", new URLSearchParams(), ctx.signal);
    expect(requests.filter(r => r.path === "/api/accounts").at(-1)!.params.toString()).toBe("");
  } finally { app.dispose(); }
});

it("preserves an explicitly chosen Session range across an account change", async () => {
  const doc = new PlainDocument(), requests: { path: string; params: URLSearchParams }[] = [];
  const client: DashboardClient = { get(path, params) {
    requests.push({ path, params: new URLSearchParams(params) });
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path.startsWith("/api/session/")) return Promise.resolve(envelope(sessionFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const range = { from: 1000, to: 9000 };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, initialRoute: { page: "session", id: "session-garden", unit: "tokens", tz: "UTC", range } });
  try {
    await settle(); pick(doc, "Account B"); await settle();
    const request = requests.filter(r => r.path === "/api/session/session-garden").at(-1)!;
    expect(request.params.get("account")).toBe(accounts[1]!.id);
    expect(request.params.get("from")).toBe("1000"); expect(request.params.get("to")).toBe("9000");
  } finally { app.dispose(); }
});

it("preserves an explicitly reselected default Session range after Back", async () => {
  const doc = new PlainDocument(), win = new EventTarget();
  const location = { hash: "#/session/session-garden?unit=tokens&tz=UTC" }, entries = [location.hash], states: unknown[] = [null]; let index = 0;
  const history = {
    get state() { return states[index]; },
    replaceState(state: unknown, _unused: string, url: string) { states[index] = state; entries[index] = url; location.hash = url; },
    pushState(state: unknown, _unused: string, url: string) { entries.splice(++index); states.splice(index); entries.push(url); states.push(state); location.hash = url; },
    back() { if (index) { location.hash = entries[--index]!; win.dispatchEvent(new Event("popstate")); } },
  };
  Object.assign(win, { location, history }); Object.defineProperty(doc, "defaultView", { value: win });
  const contexts: import("../dashboard-v4-contract.js").DashboardPageContext[] = [];
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = ctx => { contexts.push(ctx); return { refresh: async () => {}, dispose() {} }; };
  const client: DashboardClient = { get(path) { return Promise.resolve(envelope(path === "/api/accounts" ? accounts : statusFixture())) as never; } };
  const app = startDashboard({ document: doc.asDocument(), now: () => now, client, mounts: { session: mount, calibration: mount } });
  try {
    await settle(); const range = { from: 1000, to: 9000 }, route = { page: "session" as const, id: "session-garden", unit: "tokens" as const, tz: "UTC", range };
    contexts.at(-1)!.navigate(route, { replace: true }); contexts.at(-1)!.navigate(route);
    contexts.at(-1)!.navigate({ page: "calibration" }); history.back(); await settle(); pick(doc, "Account B"); await settle();
    expect(contexts.at(-1)!.route).toEqual(route);
  } finally { app.dispose(); }
});

it("recomputes a server-chosen Session range after restoring its history entry", async () => {
  const doc = new PlainDocument(), win = new EventTarget();
  const location = { hash: "#/session/session-garden?unit=tokens&tz=UTC&from=1000&to=9000" };
  let state: unknown = { usageDashboardDepth: 0, usageSessionAutoRange: true };
  const history = { get state() { return state; }, replaceState(next: unknown, _unused: string, url: string) { state = next; location.hash = url; }, pushState(next: unknown, _unused: string, url: string) { state = next; location.hash = url; }, back() {} };
  Object.assign(win, { location, history }); Object.defineProperty(doc, "defaultView", { value: win });
  const contexts: import("../dashboard-v4-contract.js").DashboardPageContext[] = [];
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = ctx => { contexts.push(ctx); return { refresh: async () => {}, dispose() {} }; };
  const client: DashboardClient = { get(path) { return Promise.resolve(envelope(path === "/api/accounts" ? accounts : statusFixture())) as never; } };
  const app = startDashboard({ document: doc.asDocument(), now: () => now, client, mounts: { session: mount } });
  try {
    await settle(); expect(contexts.at(-1)!.route).toMatchObject({ page: "session", range: { from: 1000, to: 9000 } });
    pick(doc, "Account B"); await settle(); expect(contexts.at(-1)!.route).toEqual({ page: "session", id: "session-garden", unit: "tokens", tz: "UTC" });
  } finally { app.dispose(); }
});

it("clears old freshness while the new account status is pending", async () => {
  const doc = new PlainDocument(), pending: Pending[] = [];
  const client: DashboardClient = { get(path, params, signal) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status" && params.get("account") === accounts[1]!.id) return deferred(path, params, signal, pending);
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture({ lastIngestAt: now - 60_000 }))) as never;
    if (path === "/api/overview") return Promise.resolve(envelope(overviewFixture())) as never;
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); pick(doc, "Account A"); await settle();
    const freshness = descendants(doc.body).find(n => n.className === "freshness")!;
    const indicator = descendants(doc.body).find(n => n.className === "freshness-indicator")!;
    expect(freshness.getAttribute("data-state")).toBe("fresh"); expect(indicator.getAttribute("aria-label")).not.toBe("Last update unavailable");
    pick(doc, "Account B"); await settle();
    expect(freshness.getAttribute("data-state")).toBe("loading"); expect(indicator.getAttribute("aria-label")).toBe("Last update unavailable");
    pendingFor(pending, "/api/status", accounts[1]!.id).resolve(envelope(statusFixture({ lastIngestAt: now }))); await settle();
    expect(freshness.getAttribute("data-state")).toBe("fresh");
  } finally { app.dispose(); }
});

it("explains where older calls may be when a selected balance has no calls", async () => {
  const doc = new PlainDocument();
  const client: DashboardClient = { get(path, params) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    return Promise.resolve(envelope({ ...overviewFixture(), showUnknownAccountHint: params.get("account") === accounts[0]!.id })) as never;
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); expect(doc.body.textContent).not.toContain("Calls from before this version");
    pick(doc, "Account A"); await settle();
    const note = descendants(doc.body).find(node => node.className === "notice" && node.textContent.includes("Calls from before this version"));
    expect(note?.textContent).toContain("Unknown account");
    pick(doc, "Account B"); await settle();
    expect(doc.body.textContent).not.toContain("Calls from before this version");
  } finally { app.dispose(); }
});

it("shows the budget setup hint only for a specific account without a budget, including after slow replies", async () => {
  const doc = new PlainDocument(), pending: Pending[] = []; let delayA = false;
  const withoutBudget = () => { const data = overviewFixture(); data.pace.budget = null; data.pace.evenPace = null; return data; };
  const client: DashboardClient = { get(path, params, signal) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") {
      const account = params.get("account");
      if (account === accounts[0]!.id && delayA) return deferred(path, params, signal, pending);
      return Promise.resolve(envelope(account === accounts[1]!.id ? overviewFixture() : withoutBudget())) as never;
    }
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  const hint = "/spider config set usage.monthlyBudget <credits> --global";
  const details = () => descendants(doc.body).find(n => n.className === "pace-popover")!;
  const open = () => { descendants(doc.body).find(n => n.className === "pace-trigger")!.click(); expect(details().hidden).toBe(false); };
  try {
    await settle(); open(); expect(details().textContent).not.toContain(hint);
    await app.refresh(); await settle(); expect(details().hidden).toBe(false); expect(details().textContent).not.toContain(hint);
    pick(doc, "Unknown account"); await settle(); open(); expect(details().textContent).not.toContain(hint);
    pick(doc, "Account A"); await settle(); open(); expect(details().textContent).toContain(hint);
    await app.refresh(); await settle(); expect(details().textContent).toContain(hint);
    delayA = true; void app.refresh(); await settle(); const old = pendingFor(pending, "/api/overview", accounts[0]!.id);
    pick(doc, "Unknown account"); await settle(); open(); old.resolve(envelope(withoutBudget())); await settle();
    expect(details().textContent).not.toContain(hint);
    pick(doc, "Account B"); await settle(); open(); expect(details().textContent).not.toContain(hint); expect(details().textContent).toContain("Budget");
    pick(doc, "All accounts"); await settle(); open(); expect(details().textContent).not.toContain(hint);
  } finally { app.dispose(); for (const request of pending) request.resolve(envelope([])); }
});

it("shows account balances and an incomplete total without changing the picker", async () => {
  const doc = new PlainDocument();
  const client: DashboardClient = { get(path) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    const data = overviewFixture(); data.pace.usedSource = "pi"; data.pace.counterAvailable = false;
    const balances = { rows: [
      { label: "Synthetic A", used: 125, allowance: 1000, readAt: now - 86400000, availability: "stale" },
      { label: "Synthetic B", used: 210, allowance: 2000, readAt: now, availability: "available" },
      { label: "Synthetic C", used: null, allowance: null, readAt: null, availability: "unavailable" },
    ], total: 335, complete: false, asOf: now - 86400000 };
    return Promise.resolve(envelope({ ...data, balances })) as never;
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle();
    const section = descendants(doc.body).find(n => n.getAttribute("data-panel") === "balances")!;
    expect(section).toBeDefined();
    expect(section.hidden).toBe(false);
    expect(section.textContent).toContain("Synthetic A"); expect(section.textContent).toContain("125");
    expect(section.textContent).toContain("1,000"); expect(section.textContent).toContain("old");
    expect(section.textContent).toContain("Synthetic B"); expect(section.textContent).toContain("210");
    expect(section.textContent).toContain("Synthetic C"); expect(section.textContent).toContain("No reading this period");
    expect(section.textContent).toContain("335"); expect(section.textContent).toContain("incomplete");
    const total = elements(section, "tr").find(row => row.textContent.includes("Total (incomplete)"))!;
    expect(total.textContent).toContain("as of"); expect(total.textContent).toContain("(old)");
    descendants(doc.body).find(n => n.className === "pace-trigger")!.click();
    expect(descendants(doc.body).find(n => n.className === "pace-popover")!.textContent).not.toContain("Counter unavailable");
  } finally { app.dispose(); }
});

it("shows the budget hint on All only when the server says it is applicable", async () => {
  const doc = new PlainDocument(); let single = true;
  const client: DashboardClient = { get(path) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts)) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    const data = overviewFixture(); data.pace.budget = null;
    return Promise.resolve(envelope({ ...data, showBudgetHint: single })) as never;
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  const hint = "/spider config set usage.monthlyBudget <credits> --global";
  try {
    await settle(); descendants(doc.body).find(n => n.className === "pace-trigger")!.click();
    const details = () => descendants(doc.body).find(n => n.className === "pace-popover")!;
    expect(details().textContent).toContain(hint);
    single = false; await app.refresh(); await settle();
    expect(details().textContent).not.toContain(hint);
  } finally { app.dispose(); }
});

it("marks the local account and moves the marker when the local reading changes", async () => {
  const doc = new PlainDocument(); let local = 0;
  const client: DashboardClient = { get(path) {
    if (path === "/api/accounts") return Promise.resolve(envelope(accounts.map((account, index) => ({ ...account, local: index === local })))) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    return Promise.resolve(envelope(overviewFixture())) as never;
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); pick(doc, "Account A (this machine)"); await settle();
    const select = elements(doc.body, "select")[0]!; const chosen = select.value;
    local = 1; await app.refresh(); await settle();
    expect(select.value).toBe(chosen);
    expect(select.textContent).toContain("Account B (this machine)");
    expect(select.textContent).not.toContain("Account A (this machine)");
  } finally { app.dispose(); }
});

it("keeps unchanged option nodes on refresh, updates aliases, and ignores a late option list", async () => {
  const doc = new PlainDocument(), pending: Pending[] = []; let delayOptions = false;
  let options = accounts.map(item => ({ ...item }));
  const client: DashboardClient = { get(path, params, signal) {
    if (path === "/api/accounts") return delayOptions ? deferred(path, params, signal, pending) : Promise.resolve(envelope(options.map(item => ({ ...item })))) as never;
    if (path === "/api/status") return Promise.resolve(envelope(statusFixture())) as never;
    if (path === "/api/overview") { const data = overviewFixture(); data.pace.budget = null; data.pace.evenPace = null; return Promise.resolve(envelope(data)) as never; }
    throw new Error(`unexpected ${path}`);
  } };
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client });
  try {
    await settle(); const select = elements(doc.body, "select")[0]!; select.focus();
    let before = [...select.children]; await app.refresh(); await settle();
    expect(select.children).toHaveLength(before.length); expect(select.children.every((node, i) => node === before[i])).toBe(true);
    expect(select.value).toBe("all"); expect(doc.activeElement).toBe(select);
    pick(doc, "Account A"); await settle(); before = [...select.children];
    await app.refresh(); await settle();
    expect(select.children).toHaveLength(before.length); expect(select.children.every((node, i) => node === before[i])).toBe(true);
    expect(select.value).toBe(`id:${accounts[0]!.id}`);
    delayOptions = true; void app.refresh(); await settle(); const old = pending.find(item => item.path === "/api/accounts")!;
    expect(old).toBeDefined(); pick(doc, "Account B"); await settle();
    old.resolve(envelope([{ id: accounts[0]!.id, label: "Stale alias" }])); await settle();
    expect(select.value).toBe(`id:${accounts[1]!.id}`); expect(select.textContent).not.toContain("Stale alias");
    descendants(doc.body).find(n => n.className === "pace-trigger")!.click();
    const details = () => descendants(doc.body).find(n => n.className === "pace-popover")!;
    const beforeHint = details().textContent; expect(beforeHint).toContain("/spider config set usage.monthlyBudget <credits> --global");
    delayOptions = false; options = [{ ...accounts[0]! }, { ...accounts[1]!, label: "Renamed B" }, { ...accounts[2]! }];
    await app.refresh(); await settle();
    expect(select.children.map(option => option.textContent)).toEqual(["All accounts", "Unknown account", "Account A", "Renamed B", "Empty account"]);
    expect(select.value).toBe(`id:${accounts[1]!.id}`); expect(doc.activeElement).toBe(select);
    expect(details().hidden).toBe(false); expect(details().textContent).toBe(beforeHint);
    const later = pending.find(item => item !== old)!; expect(later).toBeDefined();
    before = [...select.children]; later.resolve(envelope([{ id: accounts[1]!.id, label: "Late alias" }])); await settle();
    expect(select.textContent).not.toContain("Late alias"); expect(select.children).toHaveLength(before.length); expect(select.children.every((node, i) => node === before[i])).toBe(true);
    expect(select.value).toBe(`id:${accounts[1]!.id}`); expect(details().textContent).toBe(beforeHint);
    before = [...select.children]; await app.refresh(); await settle();
    expect(select.children).toHaveLength(before.length); expect(select.children.every((node, i) => node === before[i])).toBe(true);
    expect(select.value).toBe(`id:${accounts[1]!.id}`);
  } finally { app.dispose(); for (const request of pending) request.resolve(envelope([])); }
});

it("adds only one labeled native select and keeps keyboard focus through a change", async () => {
  const doc = new PlainDocument();
  const client: DashboardClient = { get(path) { return Promise.resolve(envelope(path === "/api/accounts" ? accounts : statusFixture())) as never; } };
  const mount: import("../dashboard-v4-contract.js").DashboardPageMount = () => ({ refresh: async () => {}, dispose() {} });
  const app = startDashboard({ document: doc.asDocument(), history: false, now: () => now, client, mounts: { overview: mount } });
  try {
    await settle(); const selects = elements(doc.body, "select"); expect(selects).toHaveLength(1);
    expect(elements(doc.body, "input")).toHaveLength(0); expect(elements(doc.body, "button")).toHaveLength(4);
    const select = selects[0]!; expect(select.getAttribute("aria-label")).toBe("Account");
    expect(select.listeners.get("keydown")?.size ?? 0).toBe(0);
    select.focus(); pick(doc, "Account B"); await settle(); expect(doc.activeElement).toBe(select);
  } finally { app.dispose(); }
});
