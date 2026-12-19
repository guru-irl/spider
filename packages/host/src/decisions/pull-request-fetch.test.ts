import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDbAt } from "@spider/db-core";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createPullRequestFetcher, PullRequestRefresh, type PullRequestFetcher, type PullRequestTransport } from "./pull-request-fetch";
import { parsePullRequest, pullRequestView, type PullRequestResult } from "./pull-requests";
import { openDecisionStore } from "./store";
import { executeDecisionAction } from "./actions";
import { StatusScreen } from "@spider/ui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

beforeEach(() => {
  vi.stubEnv("GH_TOKEN", "");
  vi.stubEnv("GITHUB_TOKEN", "");
  onTestFinished(() => { vi.unstubAllEnvs(); });
});

const gh = parsePullRequest("https://github.com/example/repo/pull/42")!;
const nextGh = parsePullRequest("https://github.com/example/repo/pull/43")!;
const ado = parsePullRequest("https://dev.azure.com/Example/Sample%20Project/_git/Repo/pullrequest/17")!;
const success = (stdout: string) => ({ ok: true, stdout, stderr: "" });
const failure = (stderr: string) => ({ ok: false, stdout: "", stderr });
const noHttp = () => Promise.reject(new Error("Unexpected HTTP request"));
const refreshWindow = 600_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(fetcher: PullRequestFetcher) {
  const dir = mkdtempSync(join(tmpdir(), "status-pr-fetch-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  const db = openDbAt(join(dir, "project.db"), "worktree");
  onTestFinished(() => db.close());
  const store = openDecisionStore(db, "session");
  let now = 0;
  const redraws: (string | null)[][] = [];
  const displayed = () => store.listPullRequests().map(pullRequestView);
  const freshService = () => {
    const service = new PullRequestRefresh(store, fetcher, { now: () => now, admitted: () => true,
      changed: () => redraws.push(displayed().map(row => row.title)) });
    onTestFinished(() => service.close());
    return service;
  };
  return { store, displayed, redraws, freshService, advance: (ms: number) => { now += ms; } };
}

it("returns cached rows before fetching and redraws with one result at a time", async () => {
  const started = deferred<void>();
  const first = deferred<PullRequestResult>();
  onTestFinished(() => { first.resolve({ kind: "unavailable" }); });
  const calls: number[] = [];
  const f = fixture(async ref => {
    calls.push(ref.number);
    if (ref.number === 42) { started.resolve(undefined); return first.promise; }
    return { kind: "draft", title: "Second pull request" };
  });
  const service = f.freshService();
  f.store.editPullRequests([gh], []);
  const refresh = service.refresh();
  await started.promise;
  expect(f.displayed()).toMatchObject([{ title: null, draft: false, fallback: "example/repo", pending: true }]);
  f.store.editPullRequests([nextGh], []);
  const overlap = service.refresh();
  expect(calls).toEqual([42]);
  first.resolve({ kind: "open", title: "First pull request" });
  await Promise.all([refresh, overlap]);
  expect(calls).toEqual([42, 43]);
  expect(f.displayed()).toMatchObject([{ title: "First pull request", draft: false }, { title: "Second pull request", draft: true }]);
  expect(f.redraws.at(-1)).toEqual(["First pull request", "Second pull request"]);
});

it("ignores a fetch for an entry removed and re-added while it was in flight", async () => {
  const started = deferred<void>();
  const first = deferred<PullRequestResult>();
  onTestFinished(() => { first.resolve({ kind: "unavailable" }); });
  let calls = 0;
  const f = fixture(async () => {
    if (++calls === 1) { started.resolve(undefined); return first.promise; }
    return { kind: "open", title: "Still open" };
  });
  const service = f.freshService();
  f.store.editPullRequests([gh], []);
  const refresh = service.refresh();
  await started.promise;
  f.store.editPullRequests([], [gh]);
  f.store.editPullRequests([gh], []);
  first.resolve({ kind: "closed" });
  await refresh;
  expect(f.displayed()).toMatchObject([{ title: "Still open" }]);
});

it("keeps good metadata through a failed refresh and retries after ten minutes", async () => {
  let calls = 0;
  const f = fixture(async () => {
    if (++calls === 1) return { kind: "draft", title: "Original title" };
    if (calls === 2) throw new Error("Unavailable; the next show after the cooldown may retry");
    return { kind: "draft", title: "Updated title" };
  });
  const service = f.freshService();
  f.store.editPullRequests([gh], []);
  await service.refresh();
  expect(f.displayed()).toMatchObject([{ title: "Original title" }]);
  f.advance(refreshWindow - 1);
  await service.refresh();
  expect(calls).toBe(1);
  f.advance(1);
  await service.refresh();
  expect(f.displayed()).toMatchObject([{ title: "Original title", draft: true }]);
  await service.refresh();
  expect(calls).toBe(2);
  f.advance(refreshWindow);
  await service.refresh();
  expect(f.displayed()).toMatchObject([{ title: "Updated title", draft: true }]);
});

it("fetches new entries on add without spending quota on other stale entries until the report is shown", async () => {
  const calls: number[] = [];
  const f = fixture(async ref => { calls.push(ref.number); return { kind: "open", title: `PR ${ref.number}` }; });
  const service = f.freshService();
  f.store.editPullRequests([gh], []);
  await service.refresh(false);
  f.advance(refreshWindow);
  f.store.editPullRequests([nextGh], []);
  await service.refresh(false);
  expect(calls).toEqual([42, 43]);
  await service.refresh();
  expect(calls).toEqual([42, 43, 42]);
});

it.each(["CLOSED", "MERGED"])("drops a %s GitHub pull request", async state => {
  const fetcher = createPullRequestFetcher({ run: async (_program, args) => {
    expect(args).toEqual(["pr", "view", "42", "--repo", "example/repo", "--json", "number,title,state,isDraft,url"]);
    return success(JSON.stringify({ number: 42, title: "Cache", state, isDraft: false, url: gh.url }));
  }, request: noHttp });
  const f = fixture(fetcher);
  f.store.editPullRequests([gh], []);
  await f.freshService().refresh();
  expect(f.displayed()).toEqual([]);
});

it.each(["active", "completed", "abandoned"])("handles Azure DevOps state %s via its fixed API endpoint", async status => {
  const f = fixture(createPullRequestFetcher({ run: async (program, args) => {
    expect(program).toBe("az");
    expect(args).toEqual(["account", "get-access-token", "--resource", "499b84ac-1321-427f-aa17-267ca6975798", "--query", "accessToken", "-o", "tsv"]);
    return success("fake-ado-token\n");
  }, request: async (url, init) => {
    expect(url).toBe("https://dev.azure.com/example/Sample%20Project/_apis/git/repositories/Repo/pullrequests/17?api-version=7.1");
    expect(init).toMatchObject({ headers: { Authorization: "Bearer fake-ado-token" }, redirect: "error" });
    return Response.json({ title: "Cache tests", status, isDraft: true });
  } }));
  f.store.editPullRequests([ado], []);
  await f.freshService().refresh();
  expect(f.displayed()).toEqual(status === "active" ? [{ title: "Cache tests", label: "!17", draft: true, url: ado.url }] : []);
});

it("tries another local GitHub account after 403 without changing the environment", async () => {
  const calls: string[] = [];
  const run: PullRequestTransport["run"] = async (program, args, options) => {
    expect(program).toBe("gh");
    calls.push(args.slice(0, 2).join(" "));
    if (args[0] === "auth" && args[1] === "status") return success('["example_shortcode"]');
    if (args[0] === "auth" && args[1] === "token") {
      expect(args.slice(-2)).toEqual(["--user", "example_shortcode"]);
      return success("fake-gh-token\n");
    }
    if (!calls.includes("auth token")) return failure("GraphQL: HTTP 403 (Forbidden)");
    expect(options.env?.GH_TOKEN).toBe("fake-gh-token");
    return success(JSON.stringify({ number: 42, title: "Fix the cache", state: "OPEN", isDraft: true, url: gh.url }));
  };
  const original = process.env.GH_TOKEN;
  const f = fixture(createPullRequestFetcher({ run, request: noHttp }));
  f.store.editPullRequests([gh], []);
  await f.freshService().refresh();
  expect(calls).toEqual(["pr view", "auth status", "auth token", "pr view"]);
  expect(f.displayed()).toMatchObject([{ title: "Fix the cache", draft: true }]);
  expect(process.env.GH_TOKEN).toBe(original);
});

it("includes the configured active account when the initial call used an environment token", async () => {
  vi.stubEnv("GH_TOKEN", "fake-env-token");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const fetcher = createPullRequestFetcher({ run: async (_program, args, { env }) => {
    if (args[0] === "auth" && args[1] === "status") {
      expect(env?.GH_TOKEN).toBeUndefined();
      // The CLI's --jq projection would exclude the only configured account if it filtered on active.
      return success(args.at(-1)?.includes("select(.active") ? "[]" : '["configured-account"]');
    }
    if (args[0] === "auth" && args[1] === "token") return success("fake-configured-token");
    if (env?.GH_TOKEN === "fake-env-token") return failure("GraphQL: HTTP 404 (Not Found)");
    if (env?.GH_TOKEN === "fake-configured-token") return success(JSON.stringify({ number: 42, title: "Found it", state: "OPEN", isDraft: false, url: gh.url }));
    return failure("Unexpected account");
  }, request: noHttp });
  expect(await fetcher(gh, new AbortController().signal)).toMatchObject({ kind: "open", title: "Found it" });
});

it("keeps cached GitHub data on rate limit and tries no account until the cooldown expires", async () => {
  const calls: string[] = [];
  let throttled = true;
  const run: PullRequestTransport["run"] = async (_program, args) => {
    calls.push(args.slice(0, 3).join(" "));
    if (args[0] === "auth") throw new Error("Unexpected account fallback during quota backoff");
    if (throttled) return failure("GraphQL: API rate limit exceeded");
    return success(JSON.stringify({ number: Number(args[2]), title: "New title", state: "OPEN", isDraft: false,
      url: `https://github.com/example/repo/pull/${args[2]}` }));
  };
  const f = fixture(createPullRequestFetcher({ run, request: noHttp }));
  const [cached] = f.store.editPullRequests([gh, nextGh], []);
  f.store.savePullRequestResult(cached!, { kind: "draft", title: "Cached title" }, 0);
  f.advance(refreshWindow);
  const service = f.freshService();
  await service.refresh();
  expect(calls).toEqual(["pr view 42"]);
  expect(f.displayed()).toMatchObject([{ title: "Cached title", draft: true }, { title: null, fallback: "example/repo" }]);
  f.advance(refreshWindow - 1);
  service.close();
  const reopened = f.freshService();
  await reopened.refresh();
  expect(calls).toEqual(["pr view 42"]);
  throttled = false;
  f.advance(1);
  await reopened.refresh();
  expect(calls).toEqual(["pr view 42", "pr view 42", "pr view 43"]);
  expect(f.displayed()).toMatchObject([{ title: "New title", draft: false }, { title: "New title" }]);
});


it.each([
  ["https://github.com/example/rate-limiter/pull/42", "Could not resolve to a Repository with the name 'example/rate-limiter'"],
  ["https://github.com/example/repo/pull/429", "Could not resolve to a PullRequest with the number of 429"],
])("tries another account after a not-found error for %s", async (url, message) => {
  const ref = parsePullRequest(url)!;
  const calls: string[] = [];
  const fetcher = createPullRequestFetcher({ run: async (_program, args, options) => {
    calls.push(args.slice(0, 2).join(" "));
    if (args[0] === "auth" && args[1] === "status") return success('["example_shortcode"]');
    if (args[0] === "auth") return success("fake-token");
    if (!options.env?.GH_TOKEN) return failure(message);
    return success(JSON.stringify({ number: ref.number, title: "Found", state: "OPEN" }));
  }, request: noHttp });
  expect(await fetcher(ref, new AbortController().signal)).toMatchObject({ kind: "open", title: "Found" });
  expect(calls).toEqual(["pr view", "auth status", "auth token", "pr view"]);
});

it("sanitizes hostile fetched titles across storage, PR receipts, current projection and screen", async () => {
  const hostile = "a\x1b]8;;https://evil.example\x1b\\b\x07\u202Ec\x9b2J";
  const f = fixture(createPullRequestFetcher({ run: async () => success(JSON.stringify({ number: 42, title: hostile, state: "OPEN" })), request: noHttp }));
  f.store.editPullRequests([gh], []);
  await f.freshService().refresh();
  const access = { store: f.store, canPost: false, onChange() {} };
  const receipt = executeDecisionAction({ action: "status", op: "pr" }, access);
  expect(receipt).toHaveProperty("text");
  const current = f.displayed();
  expect(current).toMatchObject([{ label: "#42", url: gh.url, draft: false }]);
  const screen = new StatusScreen({ height: () => 20, now: () => 0,
    theme: { fg: (_color, text) => text, bg: (_color, text) => text, bold: text => text, glyph: "*" },
    projectPath: "", sessionName: "test", currentSessionId: "session", close() {}, openDecision() {}, requestRender() {},
    readOpen: () => [], readStatus: () => [], readPullRequests: f.displayed });
  onTestFinished(() => screen.dispose());
  const row = screen.render(120).find(line => line.includes("#42"))!;
  for (const text of [f.store.listPullRequests()[0]!.title!, "text" in receipt ? receipt.text : "", current[0]!.title!, stripTerminalSequences(row)]) {
    expect(text).not.toMatch(/[\x1b\x07\x80-\x9f\u202a-\u202e\u2066-\u2069]/u);
    expect(text).toContain("a");
  }
  expect([...row.matchAll(/\x1b\]8;;([^\x1b]+)\x1b\\/gu)].map(match => match[1])).toEqual([gh.url]);
});

it("aborts an in-flight fetch on close without changing the row", async () => {
  const started = deferred<AbortSignal>();
  const result = deferred<PullRequestResult>();
  onTestFinished(() => result.resolve({ kind: "unavailable" }));
  const f = fixture(async (_ref, signal) => { started.resolve(signal); return result.promise; });
  f.store.editPullRequests([gh], []);
  const before = f.store.listPullRequests();
  const service = f.freshService();
  const flight = service.refresh();
  const signal = await started.promise;
  service.close();
  expect(signal.aborted).toBe(true);
  result.resolve({ kind: "open", title: "Too late" });
  await flight;
  expect(f.store.listPullRequests()).toEqual(before);
});

it("gets one Azure token for multiple due rows and none for GitHub-only refreshes", async () => {
  let tokens = 0;
  const f = fixture(createPullRequestFetcher({ run: async (program) => {
    if (program === "az") { tokens++; return success("fake-token"); }
    return success(JSON.stringify({ number: 42, title: "GitHub", state: "OPEN" }));
  }, request: async () => Response.json({ title: "ADO", status: "active" }) }));
  const service = f.freshService();
  f.store.editPullRequests([gh], []);
  await service.refresh();
  expect(tokens).toBe(0);
  f.store.editPullRequests([ado, parsePullRequest("https://dev.azure.com/example/sample/_git/repo/pullrequest/18")!], []);
  await service.refresh();
  expect(tokens).toBe(1);
  f.advance(refreshWindow);
  await service.refresh();
  expect(tokens).toBe(2);
});


it("marks an initial failed fetch unavailable without inventing a title", async () => {
  const f = fixture(async () => ({ kind: "unavailable" }));
  f.store.editPullRequests([ado], []);
  expect(f.displayed()[0]).toMatchObject({ title: null, pending: true, fallback: "Repo" });
  await f.freshService().refresh();
  expect(f.displayed()[0]).toMatchObject({ title: null, pending: false, fallback: "Repo" });
  const result = executeDecisionAction({ action: "status", op: "pr" }, { store: f.store, canPost: false, onChange() {} });
  expect(result).toMatchObject({ text: "!17 title unavailable (unknown)" });
});
