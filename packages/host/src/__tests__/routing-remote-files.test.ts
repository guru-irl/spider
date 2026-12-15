import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import {
  createAgentSession, createEditToolDefinition, createReadToolDefinition, DefaultResourceLoader,
  ModelRuntime, SessionManager, SettingsManager, type AgentToolResult, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore, InMemoryModelsStore } from '@earendil-works/pi-ai';
import { listEvents, openDbAt } from '@spider/db-core';
import { registerRouting, DEFAULT_ROUTING_CONFIG } from '../routing/index.js';
import { testScratchPath } from './testutil.js';

const target = 'workbench.invalid';
const description = 'Update the example';
const edits = [{ oldText: 'local', newText: 'changed' }];

function fixture() {
  const cwd = mkdtempSync(testScratchPath('remote-routing-'));
  const db = openDbAt(join(cwd, 'activity.db'), 'project');
  onTestFinished(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  const path = join(cwd, 'sample.txt');
  writeFileSync(path, 'local\nkeep');
  return { cwd, path, db, deps: { db, getCwd: () => cwd, getSessionId: () => 'fixture', config: DEFAULT_ROUTING_CONFIG } };
}

function register(f: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) {
  // If an override is absent, Pi retains its built-in definition.
  type FixtureTool = ReturnType<typeof createReadToolDefinition>;
  const tools = new Map<string, FixtureTool>([['read', createReadToolDefinition(f.cwd)]]);
  const pi = { on() {}, registerTool(tool: FixtureTool) { tools.set(tool.name, tool); } };
  registerRouting(pi as unknown as ExtensionAPI, { ...f.deps, ...extra });
  const invoke = (name: string, params: object, signal?: AbortSignal) =>
    tools.get(name)!.execute(`call-${name}`, { path: f.path, ...params }, signal, undefined, { cwd: f.cwd } as never);
  return { tools, invoke };
}

function text(result: Pick<AgentToolResult<unknown>, 'content'>) {
  return result.content.map(block => block.type === 'text' ? block.text : '').join('');
}

afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

it('does not read the local twin for remote accounting or for a remote edit preview', async () => {
  const f = fixture();
  const { tools, invoke } = register(f, {
    runRemoteFile: async () => ({ content: [{ type: 'text', text: `Wrote on ${target}` }], details: { on: target, lines: { added: 1, removed: 7 } } }),
  });
  const localRead = vi.spyOn(fs, 'readFileSync');
  const localAccess = vi.spyOn(fsPromises, 'access');
  syncBuiltinESMExports();
  const args = { on: target, path: f.path, description, edits };
  const renderer = tools.get('edit')?.renderCall ?? createEditToolDefinition(f.cwd).renderCall!;
  const theme = { fg: (_color: string, s: string) => s, bg: (_color: string, s: string) => s, bold: (s: string) => s };
  const rendered = renderer(args, theme as never, { cwd: f.cwd, argsComplete: true, state: {}, invalidate() {}, outputPad: 1 } as never);
  const result = await invoke('write', { on: target, description, content: 'new' });
  expect(rendered.render(120).join('\n')).toContain(target);
  expect(localAccess.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(localRead.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(result.details).toMatchObject({ on: target });
  expect(readFileSync(f.path, 'utf8')).toBe('local\nkeep');
  expect(listEvents(f.db, { phase: 'after' })[0]).toMatchObject({ tool: 'write', description, added: 1, removed: 7, payload: { on: target } });
});

it.each(['read', 'write', 'edit'])('refuses an explicit %s target without Herdr, leaving the local twin alone', async name => {
  const f = fixture();
  const { invoke } = register(f);
  const result = await invoke(name, { on: target, description, content: 'new', edits });
  expect(result.isError).toBe(true);
  expect(text(result)).toContain(target);
  expect(readFileSync(f.path, 'utf8')).toBe('local\nkeep');
});

it('only sends read fields from a remote read call', async () => {
  const f = fixture();
  const runRemoteFile = vi.fn(async () => ({ content: [{ type: 'text', text: 'Read on workbench.invalid' }], details: { on: target } }));
  const { invoke } = register(f, { runRemoteFile });
  await invoke('read', { on: target, offset: 2, limit: 1, op: 'write', content: 'unused' });
  expect(runRemoteFile).toHaveBeenCalledExactlyOnceWith(target, { op: 'read', path: f.path, offset: 2, limit: 1 }, undefined);
});

it('does not dispatch remote edits without a reason or after session admission is lost', async () => {
  const f = fixture();
  let admitted = true;
  const runRemoteFile = vi.fn();
  const { invoke } = register(f, { admitted: () => admitted, runRemoteFile });
  expect(text(await invoke('edit', { on: target, edits }))).toMatch(/description.*required/i);
  admitted = false;
  expect(text(await invoke('read', { on: target }))).toMatch(/session ownership/i);
  expect(runRemoteFile).not.toHaveBeenCalled();
});

// This runs Pi's schema emission, argument preparation/validation and tool hooks with a
// scripted model. No credential, model download, CLI or network call is involved.
async function withPi(f: ReturnType<typeof fixture>, names?: string[]) {
  const agentDir = join(f.cwd, 'agent');
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const faux = fauxProvider({ models: [{ id: 'fixture' }], tokensPerSecond: 100_000 });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const loader = new DefaultResourceLoader({ cwd: f.cwd, agentDir, settingsManager: settings,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    extensionFactories: [pi => registerRouting(pi, f.deps)],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: f.cwd, agentDir, resourceLoader: loader, modelRuntime: runtime,
    model: faux.getModel(), settingsManager: settings, sessionManager: SessionManager.inMemory(f.cwd), tools: names,
  });
  onTestFinished(() => session.dispose());
  await session.bindExtensions({});
  return { session, faux };
}

it('emits optional on in Pi and keeps omitted, null and empty inputs local', async () => {
  const f = fixture();
  const { session, faux } = await withPi(f, ['read', 'write', 'edit']);
  const name = 'sample.txt';
  let declared: ReturnType<typeof getCurrentTools> = [];
  faux.setResponses([
    context => {
      declared = getCurrentTools(context.messages);
      return fauxAssistantMessage(fauxToolCall('write', { path: name, description, content: 'original\nkeep', on: '' }, { id: 'write-empty' }), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage(fauxToolCall('edit', { path: name, description, edits: [{ oldText: 'original', newText: 'updated' }] }, { id: 'edit-omitted' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('read', { path: name, offset: 2, limit: 1, on: null }, { id: 'read-null' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('read', { path: name, on: target }, { id: 'read-remote' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('Done'),
  ]);
  await session.prompt('Update and read the fixture');
  for (const toolName of ['read', 'write', 'edit']) {
    const schema = declared.find(tool => tool.name === toolName)?.parameters as { properties?: Record<string, unknown>; required?: string[] } | undefined;
    expect(schema?.properties?.on).toMatchObject({ type: 'string' });
    expect(schema?.required).not.toContain('on');
  }
  const results = session.messages.filter(message => message.role === 'toolResult');
  expect(results.map(result => [result.toolCallId, result.isError])).toEqual([['write-empty', false], ['edit-omitted', false], ['read-null', false], ['read-remote', true]]);
  expect(text(results[2])).toBe('keep');
  expect(text(results[3])).toContain(target);
  expect(readFileSync(f.path, 'utf8')).toBe('updated\nkeep');
});

it('keeps read, write and edit active in Pi’s default tool set', async () => {
  const { session } = await withPi(fixture());
  expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(['read', 'write', 'edit']));
});

it('does not activate file tools outside the explicit Pi tool selection', async () => {
  const { session } = await withPi(fixture(), ['grep']);
  expect(session.getActiveToolNames()).toEqual(['grep']);
  expect(session.getAllTools().filter(tool => ['read', 'write', 'edit'].includes(tool.name))).toEqual([]);
});
