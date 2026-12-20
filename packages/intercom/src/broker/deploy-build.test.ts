import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { captureBrokerBundle, publishBrokerBuild, startWithBrokerBuild } from "./deploy-build";

test("a running broker retains its startup bundle identity after replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "broker-build-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const bundle = join(root, "broker.mjs");
  writeFileSync(bundle, "first bundle", { mode: 0o600 });
  const expected = createHash("sha256").update("first bundle").digest("hex");
  const sha256 = captureBrokerBundle(bundle);
  expect(sha256).toBe(expected);
  const boot = "boot-1";
  publishBrokerBuild(root, { version: 1, pid: 24, birth: "birth-1", boot, sha256: sha256! });
  writeFileSync(`${bundle}.next`, "replacement", {mode:0o600,flag:"wx"}); renameSync(`${bundle}.next`,bundle);
  expect(JSON.parse(readFileSync(join(root, "broker-build.json"), "utf8"))).toEqual({
    version: 1, pid: 24, birth: "birth-1", boot, sha256: expected,
  });
});

test("publishes the captured identity before starting the listener", async () => {
  const root = mkdtempSync(join(tmpdir(), "broker-build-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sha256 = "a".repeat(64);
  let served = false;
  await startWithBrokerBuild(root, sha256, async () => ({ pid: 24, birth: "birth-1", boot: "boot-1" }), () => {
    expect(existsSync(join(root, "broker-build.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(root, "broker-build.json"), "utf8"))).toEqual({ version: 1, pid: 24, birth: "birth-1", boot: "boot-1", sha256 });
    served = true;
  });
  expect(served).toBe(true);
});

test("unavailable evidence does not prevent normal broker startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "broker-build-"));
  onTestFinished(() => rmSync(root, {recursive:true,force:true}));
  let served = false;
  await startWithBrokerBuild(root,"a".repeat(64),async () => {throw Error("identity unavailable");},() => {served = true;});
  expect(served).toBe(true);
  expect(existsSync(join(root,"broker-build.json"))).toBe(false);
});

test("refuses to publish over a linked broker evidence record", () => {
  const root = mkdtempSync(join(tmpdir(), "broker-build-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "other.json");
  writeFileSync(target, "untouched", { mode: 0o600 });
  symlinkSync(target, join(root, "broker-build.json"));
  expect(() => publishBrokerBuild(root, { version: 1, pid: 24, birth: "birth-1", boot: "boot-1", sha256: "a".repeat(64) })).toThrow();
  expect(readFileSync(target, "utf8")).toBe("untouched");
});
