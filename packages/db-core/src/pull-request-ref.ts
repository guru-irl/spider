export type PullRequestRef = { key: string; url: string; number: number; repo: string } & (
  | { provider: "github"; owner: string }
  | { provider: "ado"; org: string; project: string }
);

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

/** Tombstones have only the canonical key, not the original URL. */
export function isPullRequestKey(key: string): boolean {
  const parts = /^(github|ado):([^:]+)\/([1-9]\d*)$/.exec(key);
  if (!parts) return false;
  const [, provider, path, number] = parts;
  const segments = path.split("/");
  if (provider === "github" && segments.length === 2) return parsePullRequest(`https://github.com/${path}/pull/${number}`)?.key === key;
  if (provider !== "ado" || segments.length !== 3) return false;
  const [org, project, repo] = segments;
  return parsePullRequest(`https://dev.azure.com/${org}/${project}/_git/${repo}/pullrequest/${number}`)?.key === key;
}
