import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describeCommit, git, previousTag, readHistory, tagVersion } from './history.mjs';

export function planRelease({ baseTag, head, commits, ci, dryRun = false, bump = '' }) {
  if (!['', 'auto', 'patch', 'minor'].includes(bump)) throw new Error('Bump must be auto, patch, or minor');
  if (commits.length === 0) return { skip: `no commits since ${baseTag}` };
  const changes = commits.map(describeCommit).filter(commit => commit.userFacing);
  if (changes.length === 0) return { skip: 'no user-facing changes' };
  let wouldSkip;
  if (ci?.event !== 'push' || ci.head_branch !== 'main' || ci.head_sha !== head ||
    ci.status !== 'completed' || ci.conclusion !== 'success') {
    wouldSkip = `main push CI for ${head.slice(0, 12)} has not succeeded (${ci?.conclusion || ci?.status || 'no run'})`;
    if (!dryRun) return { skip: wouldSkip };
  }
  const [major, minor, patch] = tagVersion(baseTag).split('.').map(Number);
  const minorBump = bump === 'minor' || (bump !== 'patch' && changes.some(change => change.breaking || change.type === 'feat'));
  const tag = minorBump ? `v${major}.${minor + 1}.0` : `v${major}.${minor}.${patch + 1}`;
  tagVersion(tag);
  return { tag, wouldSkip };
}

function run() {
  const { GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (process.argv[2] === '--check-drafts') {
    const ready = process.env.DRAFT_IDS.trim() === '';
    if (!ready) appendFileSync(summary, 'Skipped: publish the waiting draft before tagging another release.\n');
    appendFileSync(output, `ready=${ready}\n`);
    return;
  }
  const dryRun = process.env.DRY_RUN === 'true';
  const head = git(['rev-parse', 'HEAD']);
  const main = git(['rev-parse', 'refs/remotes/origin/main']);
  let plan;
  if (!dryRun && (process.env.GITHUB_REF !== 'refs/heads/main' || head !== main)) {
    plan = { skip: 'the run is not for the current main HEAD; dispatch again on main' };
  } else {
    const baseTag = previousTag(head);
    if (!baseTag) throw new Error('Cadence requires a previous stable version tag on this history');
    const response = execFileSync('gh', ['api',
      `repos/${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${head}&per_page=1`], { encoding: 'utf8' });
    const ci = JSON.parse(response).workflow_runs[0];
    plan = planRelease({ baseTag, head, commits: readHistory(baseTag, head), ci, dryRun, bump: process.env.BUMP });
  }
  const message = plan.skip ? `Skipped: ${plan.skip}.` : dryRun
    ? `Dry run: ${plan.tag} from ${head}.${plan.wouldSkip ? ` A live run would skip: ${plan.wouldSkip}.` : ''}`
    : `Selected ${plan.tag} from ${head}.`;
  console.log(message);
  appendFileSync(summary, `${message}\n`);
  appendFileSync(output, `tag=${plan.tag ?? ''}\nsha=${head}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
