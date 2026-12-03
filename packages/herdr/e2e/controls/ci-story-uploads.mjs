// SPDX-License-Identifier: MIT
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { complete } from '../../../../scripts/herdr-e2e.mjs';

const successOnly = new Set(['R19', 'R22', 'H-relay-poll']);
const archive = '.spider/scratch/herdr-ci/e2.tar.gz';
const reportRoot = '.spider/scratch/e2';
const actionRoot = '.spider/scratch/herdr-ci/uploads';
const upload = (kind, id, path, ifMissing, retention) => ({
  name: `Upload ${id} ${kind}`,
  uses: 'actions/upload-artifact@v4',
  with: {
    name: `herdr-headless-${kind}-${id}`, path, 'include-hidden-files': true,
    'if-no-files-found': ifMissing, ...(retention ? { 'retention-days': retention } : {}),
  },
});

export function storyUploadSteps(stories, outcome, jobStatus, reports = []) {
  const evidence = [], failures = [];
  let haveFailure = false;
  const ran = outcome === 'success' || outcome === 'failure';
  // Without an attributed failure, a nonzero runner exit is a group failure.
  const attributed = outcome === 'failure' && stories.some(id => !complete(reports, [id]));
  for (const [index, id] of stories.entries()) {
    const passed = outcome === 'success' || (attributed && complete(reports, [id]));
    const failed = ran ? !passed : jobStatus === 'failure';
    haveFailure ||= failed;
    const evidenceId = `evidence-${index}`;
    const collect = ran && ((passed && successOnly.has(id)) || id === 'R23' || id.startsWith('R24'));
    if (collect) {
      evidence.push({ ...upload('evidence', id, `${reportRoot}/*/stories/${id}.json\n${reportRoot}/_evidence/${id}/`,
        passed ? 'error' : 'warn', id === 'R23' ? 3 : 7), id: evidenceId, if: '${{ !cancelled() }}' });
    }
    if (failed || collect) {
      failures.push({ ...upload('failures', id, archive, 'ignore'),
        if: failed ? '${{ !cancelled() }}' : `\${{ !cancelled() && steps.${evidenceId}.outcome == 'failure' }}` });
    }
  }
  if (!failures.length) return [];
  // GitHub cannot loop a uses step. Build one local composite with the exact
  // artifact names, and archive e2 once for all stories that need it.
  const archiveIf = haveFailure ? '${{ !cancelled() }}' : '${{ !cancelled() && failure() }}';
  return [...evidence, {
    name: 'Archive failure artifacts', if: archiveIf, shell: 'bash',
    run: `if [ -d "${reportRoot}" ]; then\n  mkdir -p .spider/scratch/herdr-ci\n  tar --ignore-failed-read -czf "${archive}" -C .spider/scratch e2\nfi`,
  }, ...failures];
}

function readReports() {
  try {
    // The restored build does not include e2 records. Each job runs the
    // story runner once, and its invocation folder has a six-digit hex name.
    const runs = readdirSync(reportRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[\da-f]{6}$/.test(entry.name));
    if (runs.length === 1) {
      const reports = JSON.parse(readFileSync(`${reportRoot}/${runs[0].name}/matrix.json`, 'utf8'));
      if (Array.isArray(reports) && reports.every(row => row && typeof row.id === 'string')) return reports;
    }
  } catch {
    // Assembly may fail before the runner writes the matrix, or the job may
    // lose the worker during its last write. Keep the existing failure archive.
  }
  console.warn('No complete story matrix; collect failure artifacts for the whole group.');
  return [];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { STORIES, STORY_OUTCOME, JOB_STATUS, GITHUB_OUTPUT } = process.env;
  const stories = STORIES?.split(',') ?? [];
  if (!stories.length || new Set(stories).size !== stories.length || stories.some(id => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id))) {
    throw new Error('Invalid upload story list');
  }
  const steps = storyUploadSteps(stories, STORY_OUTCOME, JOB_STATUS, STORY_OUTCOME === 'failure' ? readReports() : []);
  if (steps.length) {
    mkdirSync(actionRoot, { recursive: true });
    writeFileSync(`${actionRoot}/action.yml`, JSON.stringify({
      name: 'Upload headless story artifacts', description: 'Publish evidence and failures by story ID',
      runs: { using: 'composite', steps },
    }), { flag: 'wx' });
    appendFileSync(GITHUB_OUTPUT, 'ready=true\n');
  }
}
