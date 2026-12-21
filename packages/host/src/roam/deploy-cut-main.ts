import { controllingTerminal } from '@spider/roam/deploy-approve';
import { resolveScreen } from '@spider/roam/deploy-apply-decision';
import { createApprovePlan, showCutScreen } from './deploy-cut-screen';

const [, , root, run] = process.argv;
const approve = createApprovePlan({terminal:controllingTerminal, now:Date.now, show:showCutScreen, resolve:resolveScreen});
process.exitCode = process.argv.length === 4 ? await approve(root, run, {
  out: text => process.stdout.write(text),
  err: text => process.stderr.write(text),
}) : 1;
