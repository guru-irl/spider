import { execFile } from "node:child_process";
import { scrubSecrets } from "@spider/memory";
import { terminalOutput } from "@spider/ui";
import type { DecisionStore } from "./store";
import type { PullRequestRef, PullRequestResult } from "./pull-requests";

const REFRESH_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const githubHost = "github.com";
const unavailable = { kind: "unavailable" } as const;
const rateLimited = { kind: "rate-limited" } as const;
const closed = { kind: "closed" } as const;

type FetchFlight = { adoToken?: Promise<string | undefined> };
export type PullRequestFetcher = (ref: PullRequestRef, signal: AbortSignal, flight?: FetchFlight) => Promise<PullRequestResult>;
type CommandResult = { ok: boolean; stdout: string; stderr: string };
type CommandOptions = { env?: NodeJS.ProcessEnv; cwd?: string; signal?: AbortSignal };
export type PullRequestTransport = {
  run(program: string, args: readonly string[], options: CommandOptions): Promise<CommandResult>;
  request(url: string, options: RequestInit): Promise<Response>;
};

const run: PullRequestTransport["run"] = (program, args, options) => new Promise(resolve => {
  execFile(program, [...args], { ...options, encoding: "utf8", timeout: REQUEST_TIMEOUT_MS, maxBuffer: 128 * 1024, windowsHide: true },
    (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
});

export async function readPullRequestOrigin(cwd: string): Promise<string | undefined> {
  const result = await run("git", ["remote", "get-url", "origin"], { cwd });
  return result.ok ? result.stdout.trim() : undefined;
}

const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
function titleOf(value: unknown): string {
  if (typeof value !== "string") return "";
  // Titles cross into both the terminal and the model-facing tool receipt.
  const plain = terminalOutput(value, false).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim();
  return [...scrubSecrets(plain).text].slice(0, 512).join("");
}

const isRateLimit = ({ stderr }: CommandResult) => /API rate limit exceeded|secondary rate limit|HTTP 429\b/i.test(stderr);
function tokenOf(result: CommandResult): string | undefined {
  const token = result.stdout.trim();
  if (result.ok && /^[\x21-\x7e]+$/.test(token)) return token;
}

export function createPullRequestFetcher(transport: PullRequestTransport = { run, request: fetch }): PullRequestFetcher {
  return async (ref, signal, flight = {}) => {
    try {
      if (ref.provider === "ado") {
        const token = await (flight.adoToken ??= transport.run("az", ["account", "get-access-token", "--resource", ADO_RESOURCE,
          "--query", "accessToken", "-o", "tsv"], { signal }).then(tokenOf));
        if (!token || signal.aborted) return unavailable;
        const repo = encodeURIComponent(ref.repo), project = encodeURIComponent(ref.project);
        const endpoint = `https://dev.azure.com/${ref.org}/${project}/_apis/git/repositories/${repo}/pullrequests/${ref.number}?api-version=7.1`;
        const response = await transport.request(endpoint, { headers: { Authorization: `Bearer ${token}` }, redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
        if (response.status === 429) return rateLimited;
        if (!response.ok) return unavailable;
        const value = object(await response.json());
        if (value?.status === "completed" || value?.status === "abandoned") return closed;
        const title = titleOf(value?.title);
        if (value?.status === "active" && title) return { kind: value.isDraft === true ? "draft" : "open", title };
        return unavailable;
      }

      const env: NodeJS.ProcessEnv = { ...process.env, GH_HOST: githubHost, GH_PROMPT_DISABLED: "1", GH_DEBUG: "",
        GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1" };
      const args = ["pr", "view", String(ref.number), "--repo", `${ref.owner}/${ref.repo}`, "--json", "number,title,state,isDraft,url"];
      const view = async (callEnv: NodeJS.ProcessEnv): Promise<PullRequestResult> => {
        const result = await transport.run("gh", args, { env: callEnv, signal });
        if (!result.ok) return isRateLimit(result) ? rateLimited : unavailable;
        const value = object(json(result.stdout));
        if (value?.number !== ref.number) return unavailable;
        if (value.state === "CLOSED" || value.state === "MERGED") return closed;
        const title = titleOf(value.title);
        if (value.state !== "OPEN" || !title) return unavailable;
        return { kind: value.isDraft === true ? "draft" : "open", title, url: typeof value.url === "string" ? value.url : undefined };
      };

      const first = await view(env);
      if (signal.aborted || first.kind !== "unavailable") return first;
      // Query only logins, and read the selected account's token separately. Never
      // put a token in argv, the global environment, the database, or an error.
      const { GH_TOKEN, GITHUB_TOKEN, ...accountEnv } = env;
      const primaryToken = GH_TOKEN || GITHUB_TOKEN;
      const selection = primaryToken ? '.hosts["github.com"] | map(.login)' : '.hosts["github.com"] | map(select(.active | not) | .login)';
      const accounts = await transport.run("gh", ["auth", "status", "--hostname", githubHost, "--json", "hosts",
        "--jq", selection], { env: accountEnv, signal });
      if (!accounts.ok) return isRateLimit(accounts) ? rateLimited : unavailable;
      const logins = json(accounts.stdout);
      if (!Array.isArray(logins)) return unavailable;
      for (const login of new Set(logins)) {
        if (signal.aborted) break;
        if (typeof login !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(login)) continue;
        const token = tokenOf(await transport.run("gh", ["auth", "token", "--hostname", githubHost, "--user", login], { env: accountEnv, signal }));
        if (!token || token === primaryToken) continue;
        if (signal.aborted) break;
        const result = await view({ ...accountEnv, GH_TOKEN: token });
        if (result.kind !== "unavailable") return result;
      }
      return unavailable;
    } catch { return unavailable; }
  };
}

type RefreshPorts = { now(): number; admitted(): boolean; changed(): void };

export class PullRequestRefresh {
  private readonly controller = new AbortController();
  private flight?: Promise<void>;
  private includeStale = false;
  private readonly cooldown = new Map<PullRequestRef["provider"], number>();

  constructor(private readonly store: DecisionStore, private readonly fetcher: PullRequestFetcher, private readonly ports: RefreshPorts) {}

  refresh(includeStale = true): Promise<void> {
    this.includeStale ||= includeStale;
    // Start only after the current render or tool call has read its cached rows.
    return this.flight ??= Promise.resolve().then(() => this.fetchDue());
  }

  close(): void { this.controller.abort(); }

  private async fetchDue(): Promise<void> {
    const { signal } = this.controller;
    const flight: FetchFlight = {};
    try {
      while (!signal.aborted && this.ports.admitted()) {
        const now = this.ports.now();
        const rows = this.store.listPullRequests();
        for (const { ref, lastAttempt, rateLimited } of rows) {
          if (rateLimited && lastAttempt !== null) this.defer(ref.provider, lastAttempt);
        }
        const row = rows.find(({ ref, lastAttempt }) => (lastAttempt === null || (this.includeStale && lastAttempt + REFRESH_MS <= now)) &&
          (this.cooldown.get(ref.provider) ?? -Infinity) <= now);
        if (!row) return;
        let result: PullRequestResult;
        try { result = await this.fetcher(row.ref, signal, flight); }
        catch { result = unavailable; }
        if (signal.aborted || !this.ports.admitted()) return;
        const at = this.ports.now();
        if (result.kind === "rate-limited") this.defer(row.ref.provider, at);
        if (this.store.savePullRequestResult(row, result, at)) this.ports.changed();
      }
    } catch { /* Metadata is best-effort. A later show can try again. */ }
    finally {
      this.flight = undefined;
      this.includeStale = false;
    }
  }

  private defer(provider: PullRequestRef["provider"], at: number): void {
    this.cooldown.set(provider, Math.max(at + REFRESH_MS, this.cooldown.get(provider) ?? -Infinity));
  }
}
