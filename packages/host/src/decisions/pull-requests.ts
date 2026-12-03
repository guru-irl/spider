import type { StatusPullRequest } from "@spider/ui";

export type PullRequestRef = { key: string; url: string; number: number; repo: string } & (
  | { provider: "github"; owner: string }
  | { provider: "ado"; org: string; project: string }
);
export type PullRequestState = "open" | "draft";
export type PullRequestResult = { kind: PullRequestState; title: string; url?: string } |
  { kind: "closed" | "unavailable" | "rate-limited" };
export type StoredPullRequest = {
  ref: PullRequestRef;
  generation: string;
  title: string | null;
  state: PullRequestState | null;
  lastAttempt: number | null;
  rateLimited: boolean;
};

export const PR_INPUT_HELP = "Use a PR number for the session's GitHub origin, a GitHub PR URL, or an Azure DevOps PR URL.";

const githubRepo = /^([a-z0-9][a-z0-9_-]*)\/([a-z0-9_.-]+)$/i;
const githubOrigin = /^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)github\.com\/|git@github\.com:)([^/]+\/[^/]+?)\/?$/i;

function github(repo: string, number: number): PullRequestRef | undefined {
  const match = githubRepo.exec(repo.toLowerCase());
  if (!match || match[2] === "." || match[2] === "..") return;
  const owner = match[1]!, name = match[2]!;
  return { provider: "github", key: `github:${owner}/${name}/${number}`, number, owner, repo: name,
    url: `https://github.com/${owner}/${name}/pull/${number}` };
}

function segment(raw: string): string {
  const value = decodeURIComponent(raw);
  if (!value.trim() || value === "." || value === ".." || /[\/\\\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) throw new Error("Invalid PR path segment.");
  return value;
}

export const isPullRequestNumber = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value.trim());

export function parsePullRequest(value: unknown, origin?: string): PullRequestRef | undefined {
  if (typeof value !== "string") return;
  const input = value.trim();
  if (!input || input.length > 2048 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(input)) return;
  const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/i.exec(input);
  const ado = /^https:\/\/(?:dev\.azure\.com\/([^/?#]+)|([a-z0-9-]+)\.visualstudio\.com)\/([^/?#]+)\/_git\/([^/?#]+)\/pullrequest\/(\d+)\/?$/i.exec(input);
  const number = Number(gh?.[2] ?? ado?.[5] ?? (isPullRequestNumber(input) ? input : NaN));
  if (!Number.isSafeInteger(number) || number < 1) return;
  if (gh) return github(gh[1]!, number);
  if (ado) {
    try {
      const org = segment((ado[1] ?? ado[2])!).toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]*$/.test(org)) return;
      const project = segment(ado[3]!), repo = segment(ado[4]!);
      const path = [project, repo].map(part => encodeURIComponent(part.toLowerCase())).join("/");
      return { provider: "ado", key: `ado:${org}/${path}/${number}`, org, project, repo, number,
        url: `https://dev.azure.com/${org}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${number}` };
    } catch { return; }
  }
  const remote = githubOrigin.exec(origin?.trim() ?? "");
  if (remote) return github(remote[1]!.replace(/\.git$/i, ""), number);
}

export const pullRequestLabel = (ref: PullRequestRef): string => `${ref.provider === "ado" ? "!" : "#"}${ref.number}`;
export function pullRequestView({ ref, title, state, lastAttempt }: StoredPullRequest): StatusPullRequest {
  return { label: pullRequestLabel(ref), title, url: ref.url, draft: state === "draft",
    ...(title === null ? { fallback: ref.provider === "github" ? `${ref.owner}/${ref.repo}` : ref.repo, pending: lastAttempt === null } : {}) };
}
