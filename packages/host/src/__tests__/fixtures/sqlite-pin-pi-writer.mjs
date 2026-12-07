import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  ModelRuntime, SessionManager, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";

const { next, nextShim, ready, shim, pointer, release, removeA } = JSON.parse(process.env.FIXTURE_PUBLICATION);
const cwd = process.cwd();
const agentDir = process.env.PI_CODING_AGENT_DIR;
const state = globalThis[Symbol.for("spider.test.sqlite-pin-pi")] = { inputs: 0, turns: 0, effects: [], ports: [] };
const provider = fauxProvider({ models: [{ id: "fixture" }], tokensPerSecond: 0 });
const models = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
  modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
models.registerNativeProvider(provider.provider);
const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
const notices = [];
const errors = [];
const runtime = await createAgentSessionRuntime(async options => {
  const services = await createAgentSessionServices({ cwd: options.cwd, agentDir, modelRuntime: models, settingsManager: settings,
    resourceLoaderOptions: { additionalExtensionPaths: [shim], noExtensions: true, noSkills: true, noContextFiles: true,
      noThemes: true, noPromptTemplates: true, systemPromptOverride: () => "Offline SQLite lock fixture." } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  return { ...await createAgentSessionFromServices({ services, sessionManager: options.sessionManager, sessionStartEvent: options.sessionStartEvent,
    model: provider.getModel(), noTools: "builtin" }), services, diagnostics: services.diagnostics };
}, { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) });

function bind(session) {
  return session.bindExtensions({ mode: "tui", uiContext: { notify: message => notices.push(message) },
    commandContextActions: {}, onError: error => errors.push(error.error) });
}

async function useA(phase) {
  const runner = runtime.session.extensionRunner;
  const tools = runner.getAllRegisteredTools().map(tool => tool.definition.name);
  assert.deepEqual(tools, ["fixture_a"], `Expected release A (${phase}), got ${JSON.stringify({ tools, notices, effects: state.effects })}`);
  const tool = runner.getToolDefinition("fixture_a");
  const { details } = await tool.execute("fixture", { phase }, undefined, undefined, runner.createToolContext("fixture", undefined));
  assert.deepEqual(details, { pid: process.pid, row: 41 });
  return details.row;
}

async function acknowledge(phase, row) {
  const reply = once(process, "message");
  process.send({ phase, pid: process.pid, firstOpen: state.writer.open, row });
  const [message] = await reply;
  assert.deepEqual(message, { ack: phase });
}

function publish(path, bytes) {
  writeFileSync(`${path}.new`, bytes, { flag: "wx", mode: 0o600 });
  renameSync(`${path}.new`, path);
}

try {
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  await acknowledge("baseline", await useA("writer"));

  let runner = runtime.session.extensionRunner;
  await runtime.session.reload();
  assert.notEqual(runtime.session.extensionRunner, runner);
  await useA("read");

  publish(ready, next);
  publish(shim, readFileSync(nextShim));
  publish(pointer, JSON.stringify(release));
  if (removeA) rmSync(removeA, { recursive: true });
  runner = runtime.session.extensionRunner;
  await runtime.session.reload();
  assert.notEqual(runtime.session.extensionRunner, runner);
  if (removeA) {
    const tools = runtime.session.extensionRunner.getAllRegisteredTools().map(tool => tool.definition.name);
    assert.deepEqual(tools.filter(name => name.startsWith("fixture_")), []);
    assert.deepEqual(state.effects, ["module:a", "factory:a", "factory:a"]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /^Spider update not loaded: .* Restart Pi /);
    await acknowledge("refused", state.writer.prepare("SELECT value FROM fixture").pluck().get());
  } else {
    await acknowledge("both-open", await useA("reader"));
    await acknowledge("second-closed", await useA("close"));

    runner = runtime.session.extensionRunner;
    assert.deepEqual(await runtime.newSession(), { cancelled: false });
    assert.notEqual(runtime.session.extensionRunner, runner);
    await useA("read");

    const other = join(cwd, "different-cwd");
    mkdirSync(other);
    const resumed = join(cwd, "resume.jsonl");
    publish(resumed, JSON.stringify({ type: "session", version: 3, id: "fixture", timestamp: "2026-01-01T00:00:00.000Z", cwd: other }) + "\n");
    runner = runtime.session.extensionRunner;
    assert.deepEqual(await runtime.switchSession(resumed), { cancelled: false });
    assert.equal(runtime.cwd, other);
    assert.notEqual(runtime.session.extensionRunner, runner);
    await acknowledge("after-switch", await useA("read"));

    assert.deepEqual(state.effects, ["module:a", ...Array(5).fill("factory:a")]);
    assert.deepEqual(state.ports.slice(2), Array(3).fill(["nextClipboard", "NextEditor", "NextEditor", VERSION]));
    assert.deepEqual(notices, []);
  }
  assert.equal(state.inputs, 0);
  assert.equal(state.turns, 0);
  assert.equal(provider.state.callCount, 0);
  assert.deepEqual(errors, []);
} finally {
  try { await runtime.dispose(); }
  finally {
    if (state.reader?.open) state.reader.close();
    if (state.writer?.open) state.writer.close();
    process.disconnect();
  }
}
