import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import {
  createAgentSession, createEditToolDefinition, createReadToolDefinition, DefaultResourceLoader,
  ModelRuntime, SessionManager, SettingsManager, initTheme, type AgentToolResult, type ExtensionAPI, type MessageEndEvent,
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
  const handlers = new Map<string, (event: any) => any>();
  const pi = { on(name: string, handler: (event: any) => any) { handlers.set(name, handler); }, registerTool(tool: FixtureTool) { tools.set(tool.name, tool); } };
  registerRouting(pi as unknown as ExtensionAPI, { ...f.deps, ...extra });
  const invoke = (name: string, params: object, signal?: AbortSignal) =>
    tools.get(name)!.execute(`call-${name}`, { path: f.path, ...params }, signal, undefined, { cwd: f.cwd } as never);
  return { tools, invoke, handlers };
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
  const localAsyncRead = vi.spyOn(fsPromises, 'readFile');
  syncBuiltinESMExports();
  const args = { on: target, path: f.path, description, edits };
  const renderer = tools.get('edit')?.renderCall ?? createEditToolDefinition(f.cwd).renderCall!;
  const theme = { fg: (_color: string, s: string) => s, bg: (_color: string, s: string) => s, bold: (s: string) => s };
  const ctx = { cwd: f.cwd, argsComplete: false, state: {}, invalidate() {}, outputPad: 1 };
  // The model may stream the target last, after the path and edit blocks.
  const pending = renderer({ path: f.path, edits } as never, theme as never, ctx as never);
  const rendered = renderer(args, theme as never, { ...ctx, argsComplete: true, lastComponent: pending } as never);
  const result = await invoke('write', { on: target, description, content: 'new' });
  expect(rendered.render(120).join('\n')).toContain(target);
  expect(localAccess.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(localAsyncRead.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(localRead.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(result.details).toMatchObject({ on: target });
  expect(readFileSync(f.path, 'utf8')).toBe('local\nkeep');
  expect(listEvents(f.db, { phase: 'after' })[0]).toMatchObject({ tool: 'write', description, added: 1, removed: 7, payload: { on: target } });
});


it('does not preview a local edit when the final remote target was absent in the last stream update', async () => {
  const f = fixture();
  const { tools, handlers } = register(f);
  const localAccess = vi.spyOn(fsPromises, 'access');
  syncBuiltinESMExports();
  const args = { path: f.path, edits };
  const renderer = tools.get('edit')!.renderCall!;
  const theme = { fg: (_color: string, value: string) => value, bg: (_color: string, value: string) => value, bold: (value: string) => value };
  const ctx = { cwd: f.cwd, toolCallId: 'call-edit', argsComplete: false, state: {}, invalidate() {}, outputPad: 1 };
  const pending = renderer(args as never, theme as never, ctx as never);
  // Pi sends the final assistant message to extensions, then marks the
  // pending row complete without replacing its last streamed arguments.
  handlers.get('message_end')!({
    type: 'message_end',
    message: fauxAssistantMessage(fauxToolCall('edit', { ...args, on: target }, { id: ctx.toolCallId }), { stopReason: 'toolUse' }),
  } satisfies MessageEndEvent);
  const complete = { ...ctx, argsComplete: true, lastComponent: pending };
  const rendered = renderer(args as never, theme as never, complete as never);
  // Pi 1.11 looks at the file a moment later.
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(localAccess.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(rendered.render(120).join('\n')).toContain(target);
  handlers.get('message_end')!({ type: 'message_end', message: fauxAssistantMessage('Done') } satisfies MessageEndEvent);
  expect(renderer(args as never, theme as never, complete as never).render(120).join('\n')).toContain(target);
  await new Promise(resolve => setImmediate(resolve));
  expect(localAccess.mock.calls.some(([path]) => path === f.path)).toBe(false);
});


it.each(['local', 'remote'])('defers the edit preview until execution confirms the %s target', async route => {
  initTheme('dark', false);
  const f = fixture();
  let finishPreview!: () => void;
  const previewRendered = new Promise<void>(resolve => { finishPreview = resolve; });
  let previewStarted = false;
  const access = fsPromises.access;
  vi.spyOn(fsPromises, 'access').mockImplementation((path, mode) => {
    if (path === f.path) previewStarted = true;
    return access(path, mode);
  });
  syncBuiltinESMExports();
  const runRemoteFile = vi.fn(async () => ({ content: [{ type: 'text', text: 'Confirmed remote success' }], details: { on: target } }));
  const makeEditDelegate = (cwd: string) => {
    const delegate = createEditToolDefinition(cwd);
    return { async execute(...args: Parameters<typeof delegate.execute>) {
      await previewRendered;
      return delegate.execute(...args);
    } };
  };
  const { tools, invoke } = register(f, { runRemoteFile, makeEditDelegate });
  const args = { path: f.path, edits };
  const renderer = tools.get('edit')!.renderCall!;
  const theme = { fg: (_color: string, value: string) => value, bg: (_color: string, value: string) => value, bold: (value: string) => value };
  let component: ReturnType<typeof renderer> | undefined;
  const render = () => { component = renderer(args as never, theme as never, { ...ctx, lastComponent: component } as never); };
  const ctx = { cwd: f.cwd, toolCallId: 'call-edit', argsComplete: true, isPartial: true, state: {}, outputPad: 1,
    invalidate() { render(); if (component?.render(120).join('\n').includes('changed')) finishPreview(); },
  };
  render();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(previewStarted).toBe(false);
  const on = route === 'remote' ? target : undefined;
  const result = await invoke('edit', { on, description, edits });
  expect(result.isError).not.toBe(true);
  expect(previewStarted).toBe(route === 'local');
  expect(runRemoteFile).toHaveBeenCalledTimes(route === 'remote' ? 1 : 0);
  if (on) expect(component!.render(120).join('\n')).toContain(on);
  expect(readFileSync(f.path, 'utf8')).toBe(route === 'local' ? 'changed\nkeep' : 'local\nkeep');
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


it.each(['edit', 'write'])('preserves confirmed remote %s success if local accounting fails', async name => {
  const f = fixture();
  const runRemoteFile = vi.fn(async () => ({ content: [{ type: 'text', text: 'Confirmed remote success' }], details: { on: target } }));
  const { invoke, handlers } = register(f, { runRemoteFile });
  const input = { on: target, path: f.path, description, edits, content: 'new' };
  const failure = vi.spyOn(f.db, 'withRetry')
    .mockImplementationOnce(() => { throw new Error('test accounting error'); })
    .mockImplementationOnce(() => { throw new Error('test correlation error'); });
  const result = await invoke(name, input);
  const patch = handlers.get('tool_result')!({ ...result, toolName: name, toolCallId: `call-${name}`, parentToolCallId: 'parent', input });
  expect(result.isError).not.toBe(true);
  expect(text(patch ?? result)).toMatch(/Confirmed remote success.*local activity accounting/s);
  expect(text(patch ?? result).match(/local activity accounting/gi)).toHaveLength(1);
  expect(text(patch ?? result)).not.toContain('test accounting error');
  expect(listEvents(f.db, { phase: 'after' })).toEqual([]);
  expect(runRemoteFile).toHaveBeenCalledTimes(1);
  failure.mockRestore();
});

it('keeps the recorded result and reports a post-mutation routing hook failure separately', async () => {
  const f = fixture();
  const runRemoteFile = vi.fn(async () => ({ content: [{ type: 'text', text: 'Confirmed remote success' }], details: { on: target } }));
  const { invoke, handlers } = register(f, { runRemoteFile });
  const input = { on: target, path: f.path, description, content: 'new' };
  const result = await invoke('write', input);
  vi.spyOn(f.db, 'withRetry').mockImplementationOnce(() => { throw new Error('test correlation error'); });
  const patch = handlers.get('tool_result')!({ ...result, toolName: 'write', toolCallId: 'call-write', parentToolCallId: 'parent', input });
  expect(patch?.isError).not.toBe(true);
  expect(text(patch)).toMatch(/Confirmed remote success.*local activity accounting/s);
  expect(text(patch)).not.toContain('test correlation error');
  expect(listEvents(f.db, { phase: 'after' })).toHaveLength(1);
  expect(runRemoteFile).toHaveBeenCalledTimes(1);
});


it('keeps a confirmed remote mutation when routing cannot index its output', async () => {
  const f = fixture();
  const runRemoteFile = vi.fn(async () => ({ content: [{ type: 'text', text: 'Confirmed remote success' }], details: { on: target } }));
  const { invoke, handlers } = register(f, {
    runRemoteFile, config: { ...DEFAULT_ROUTING_CONFIG, autoIndexThreshold: 1 },
  });
  const input = { on: target, path: f.path, description, content: 'new' };
  const result = await invoke('write', input);
  f.db.prepare("CREATE TRIGGER fail_queue BEFORE INSERT ON embed_queue BEGIN SELECT RAISE(ABORT, 'queue failure'); END").run();
  const patch = handlers.get('tool_result')!({ ...result, toolName: 'write', toolCallId: 'call-write', parentToolCallId: 'parent', input });
  expect(patch?.isError).not.toBe(true);
  expect(text(patch)).toMatch(/Confirmed remote success.*local activity accounting/s);
  expect(listEvents(f.db, { phase: 'after' })).toMatchObject([{ payload: { parentToolCallId: 'parent' } }]);
  expect((f.db.prepare('SELECT COUNT(*) AS n FROM content').get() as { n: number }).n).toBe(0);
  expect(runRemoteFile).toHaveBeenCalledTimes(1);
});
