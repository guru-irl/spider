import { basename } from 'node:path';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';

const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (!agentDir) throw new Error('The smoke test needs an isolated PI_CODING_AGENT_DIR');
const settingsManager = SettingsManager.create(cwd, agentDir);
const loader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
});
await loader.reload();
const { extensions, errors } = loader.getExtensions();
if (errors.length) throw new Error(errors.map(({ path, error }) => `${path}: ${error}`).join('\n'));
const spider = extensions.find(extension => basename(extension.path) === 'package-extension.ts');
if (!spider?.tools.has('spider') || !spider.commands.has('todos') || !spider.handlers.has('session_start')) {
  throw new Error('The installed extension did not register the spider tool, todos command, and session handler');
}
const mode = process.env.PI_SUBAGENT_CHILD === '1' ? 'child' : 'parent';
console.log(`LOADED ok (${mode}): ${spider.tools.size} tools, ${spider.commands.size} commands, ${spider.handlers.size} event types`);
