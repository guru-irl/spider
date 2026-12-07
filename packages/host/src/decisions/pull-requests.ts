import type { StatusPullRequest } from "@spider/ui";

import type { PullRequestRef } from "@spider/db-core";
export { isPullRequestNumber, parsePullRequest, type PullRequestRef } from "@spider/db-core";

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

export const pullRequestLabel = (ref: PullRequestRef): string => `${ref.provider === "ado" ? "!" : "#"}${ref.number}`;
export function pullRequestView({ ref, title, state, lastAttempt }: StoredPullRequest): StatusPullRequest {
  return { label: pullRequestLabel(ref), title, url: ref.url, draft: state === "draft",
    ...(title === null ? { fallback: ref.provider === "github" ? `${ref.owner}/${ref.repo}` : ref.repo, pending: lastAttempt === null } : {}) };
}
