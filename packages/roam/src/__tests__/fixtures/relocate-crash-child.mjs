import { registerHooks } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";

// The child loads the same TypeScript sources as the test runner.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith("."))
        return next(specifier.endsWith(".js") ? `${specifier.slice(0, -3)}.ts` : `${specifier}.ts`, context);
      throw error;
    }
  },
  load(url, context, next) {
    const parsed = new URL(url);
    if (parsed.search === "?raw") {
      parsed.search = "";
      return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(parsed, "utf8"))};` };
    }
    if (!url.endsWith(".ts")) return next(url, context);
    return { format: "module", shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText };
  },
});

const [{ relocate }, { createRelocateJournal, sessionArtifactForMove }, { openJournal }, { moveRowKinds }, { arrivalNoteBytes }] = await Promise.all([
  import("../../relocate/relocate.ts"), import("../../relocate/journal.ts"), import("../../journal.ts"),
  import("../../relocate/ledger-gate.ts"), import("../../session-file.ts"),
]);
const [root, pauseAt] = process.argv.slice(2);
const HUB = "11111111-1111-4111-8111-111111111111", BOX = "22222222-2222-4222-8222-222222222222";
const MOVE = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ID = "disposable";
const keys = ["worktree:fixture:workspace", "repo:fixture"], digest = "a".repeat(64);
const stateFile = join(root, "state.json"), journal = createRelocateJournal(openJournal(join(root, "journal.db")), HUB);
const read = () => JSON.parse(readFileSync(stateFile, "utf8"));
function write(update) {
  const state = read();
  update(state);
  state.history.push({ home: state.home, owners: [...state.owners] });
  if (state.owners.length > 1 || state.home.machineId === BOX && state.owners.includes(HUB)) state.unsafe = true;
  writeFileSync(stateFile, JSON.stringify(state));
}
const ok = value => ({ ok: true, value });
const placement = machineId => ({ version: 1, sessionId: ID, machineId, historyMachine: HUB, logicalPath: ["project"],
  cwd: `/fixture/${machineId}/project`, file: `/fixture/${machineId}/session.jsonl`, stores: keys, nativeOrigin: null });
const rows = Object.fromEntries(moveRowKinds.map(kind => [kind, { count: 0, digest }]));
async function pause(point) {
  if (pauseAt !== point) return;
  process.send({ point });
  await new Promise(() => {});
}
const ports = {
  contextOnlyMove: true,
  async withSession(_id, run) { return run(); },
  async verifyLedger() { return ok(undefined); },
  newMoveId() { return MOVE; },
  journal,
  homes: {
    async read() { return read().home; },
    async list() { return [read().home]; },
    async initialize() { throw new Error("Unexpected first-home initialization"); },
    async compareAndSwap(expected, next) {
      if (!isDeepStrictEqual(read().home, expected)) return { kind: "conflict", home: read().home };
      write(state => { state.home = next; });
      if (next.state === "running" && next.machineId === BOX) await pause("after-commit");
      return { kind: "applied", home: next };
    },
  },
  async readExactHome() { return { kind: "present", home: read().home }; },
  async initialSource() { return ok(HUB); },
  async fenceResident() { return ok(undefined); },
  async unfenceResident() { return ok(undefined); },
  async check(_request, source, moveId) {
    return ok({ version: 1, compareRows: true, moveId, source, sourcePlacement: placement(HUB),
      destinationPlacement: placement(BOX), startedAt: 200 });
  },
  async publishHome() { return ok(undefined); },
  async stopSource() {
    write(state => { state.owners = []; });
    await pause("after-stop");
    return ok(undefined);
  },
  async pullSource(plan) {
    const artifactId = sessionArtifactForMove(plan.moveId), source = plan.sourcePlacement;
    const session = { file: source.file, sessionId: ID, cwd: source.cwd, leaf: "entry", size: 0,
      sha256: digest, historySha256: digest, artifactId };
    const transcriptArtifact = { kind: "session", id: artifactId, byteLength: 0, sha256: digest, chunks: [] };
    const sourceCuts = keys.map(key => ({ key, sender: HUB, streamId: HUB, through: 1 }));
    return ok({ session, transcriptArtifact, sourceCuts, rows });
  },
  async pushDestination() { return ok(undefined); },
  async installDestination(plan, captured) {
    const dest = plan.destinationPlacement;
    const session = { ...captured.session, file: dest.file, cwd: dest.cwd, artifactId: plan.moveId };
    const timestamp = "2026-01-01T00:00:00.000Z", text = "Moved";
    const arrival = { epoch: 3, timestamp, text, bytes: arrivalNoteBytes({ manifest: session, file: dest.file, cwd: dest.cwd,
      moveId: plan.moveId, sessionId: ID, epoch: 3, timestamp, text, leaf: session.leaf }) };
    const stores = keys.map((key, index) => ({ key, file: `/fixture/box/store-${index}.db`, storage: "private", machineId: BOX,
      streamId: BOX, dev: "1", ino: String(index + 1), cursor: captured.sourceCuts[index] }));
    return ok({ placement: dest, session, arrival, proof: { sessionId: ID, originMachine: HUB, stores, rows } });
  },
  async finalizeArrival() { return ok(undefined); },
  async activate() { return ok(undefined); },
  async start(home) {
    const state = read();
    if (state.owners.length || !isDeepStrictEqual(state.home, home)) throw new Error("Unsafe simulated start");
    write(next => { next.owners = [home.machineId]; });
    return ok({ terminal: "fixture" });
  },
  async confirm() { return ok({ terminal: "fixture" }); },
  async locate(machineId) { return ok(placement(machineId)); },
};
const result = await relocate({ sessionId: ID, destinationMachine: BOX }, ports);
process.send({ result });
process.disconnect();
