import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { pathToFileURL } from "node:url";
import { fileIdentity, imageIdentity, observeSqlite, startWriter } from "../../../db-core/src/__tests__/fixtures/sqlite-lock-observer";
import { stageSqliteDependencies } from "../../../db-core/src/__tests__/fixtures/sqlite-test-package";
import { boxPublication, extensionShim, publishFile } from "./fixtures/box-reload";

const initial = "SPIDER_BUILD_ID=aaaaaaa@2026-01-01T00:00:00.000Z v0.1.0\n";
const next = "SPIDER_BUILD_ID=bbbbbbb@2026-01-02T00:00:00.000Z v0.1.0\n";

function bundle(id: string, db: string, selector: URL) {
  return `import { openSqliteRaw } from ${JSON.stringify(selector.href)};
const state = globalThis[Symbol.for("spider.test.sqlite-pin-pi")];
state.effects.push("module:${id}");
export default function (pi, ports) {
  const { copyButtons, inputBand, runView, piVersion } = ports;
  state.effects.push("factory:${id}");
  state.ports.push([copyButtons.copy.name, inputBand.CustomEditor.name, runView.components.CustomEditor.name, piVersion]);
  pi.on("input", () => { state.inputs++; });
  pi.on("agent_start", () => { state.turns++; });
  pi.registerTool({
    name: "fixture_${id}", label: "Fixture reader", description: "Read the fixture WAL row",
    parameters: { type: "object", properties: { phase: { type: "string" } } },
    async execute(_call, { phase }) {
      if (phase === "writer") {
        const writer = state.writer = openSqliteRaw(${JSON.stringify(db)});
        writer.pragma("journal_mode = WAL");
        writer.pragma("wal_autocheckpoint = 0");
        writer.exec("CREATE TABLE fixture(value INTEGER); INSERT INTO fixture VALUES (41); BEGIN");
      } else if (phase === "reader") {
        const reader = state.reader = openSqliteRaw(${JSON.stringify(db)}, { readonly: true, fileMustExist: true });
        reader.exec("BEGIN");
      } else if (phase === "close") {
        state.reader.close();
      }
      const connection = phase === "reader" ? state.reader : state.writer;
      return { content: [], details: { pid: process.pid, row: connection.prepare("SELECT value FROM fixture").pluck().get() } };
    },
  });
}
`;
}

describe.skipIf(process.platform !== "linux")("pinned SQLite through Pi rebinds on Linux", () => {
  it.each([
    { name: "retains A through Pi reload after publishing B", removeLaunch: false },
    { name: "refuses a Pi rebind after A is deleted without dropping its WAL locks", removeLaunch: true },
  ])("$name", async ({ removeLaunch }) => {
    const scratch = resolve(".spider/scratch");
    mkdirSync(scratch, { recursive: true });
    const root = realpathSync(mkdtempSync(join(scratch, "pin-pi-")));
    let child: ReturnType<typeof startWriter> | undefined;
    onTestFinished(async () => {
      try { await child?.stop(); } finally { rmSync(root, { recursive: true, force: true }); }
    });
    const box = boxPublication(root);
    const db = join(root, "store.db");
    const [addonA, addonB] = (["a", "b"] as const).map(id => {
      const file = box.bundle(id), modules = dirname(dirname(box.release(id)));
      // Node type-strips exact .mts files outside node_modules only. Keep the
      // selector with the archive, next to the provisioned dependency tree.
      const selector = pathToFileURL(join(dirname(modules), "sqlite-native.mts"));
      mkdirSync(dirname(file), { recursive: true });
      copyFileSync(new URL("../../../db-core/src/sqlite-native.ts", import.meta.url), selector);
      publishFile(join(box.release(id), "package.json"), '{"type":"module"}\n');
      publishFile(file, `// ${id === "a" ? initial : next}${bundle(id, db, selector)}`);
      // B's stamp is written only when B is published.
      if (id === "a") publishFile(box.ready(id), initial);
      return stageSqliteDependencies(modules);
    });
    expect(fileIdentity(addonB)).not.toEqual(fileIdentity(addonA));
    box.activate("a");
    const nextShim = join(root, "next.ts");
    const source = readShimForB(box.bundle("b"));
    publishFile(nextShim, source);

    child = startWriter(new URL("./fixtures/sqlite-pin-pi-writer.mjs", import.meta.url), [], {
      cwd: root,
      env: { HOME: root, PI_CODING_AGENT_DIR: box.agentDir, SPIDER_GLOBAL_ROOT: box.globalRoot,
        FIXTURE_PUBLICATION: JSON.stringify({ next, nextShim, ready: box.ready("b"), shim: box.shim, pointer: box.pointer, release: box.release("b"),
          removeA: removeLaunch ? dirname(dirname(dirname(box.release("a")))) : undefined }) },
    });
    const image = imageIdentity(fileIdentity(addonA));
    const phases = removeLaunch ? ["baseline", "refused"] : ["baseline", "both-open", "second-closed", "after-switch"];
    let files: ReturnType<typeof observeSqlite>["files"] | undefined;
    for (const phase of phases) {
      await child.receive(phase, { firstOpen: true, row: 41 });
      const current = observeSqlite(child.pid, db);
      files ??= current.files;
      expect(current).toEqual({ files, images: [image], locks: ["held", "held"] });
      child.ack(phase);
    }
    expect(await child.closed).toBe(0);
  });
});

function readShimForB(file: string): string {
  // Keep the real Pi loader and vary only the two renderer inputs supplied by B.
  return extensionShim(file).replace('import * as piHost from "@earendil-works/pi-coding-agent";',
    `import * as activeHost from "@earendil-works/pi-coding-agent";
const piHost = { ...activeHost, copyToClipboard: async function nextClipboard() {}, CustomEditor: class NextEditor {} };`);
}
