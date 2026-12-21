import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { hashNativeClosure, verifyNativeClosure } from "../deploy-v14-native-closure";

const addon = "node_modules/better-sqlite3/build/Release/better_sqlite3.node";
const wrapper = "node_modules/better-sqlite3/lib/index.js";
const vector = "node_modules/sqlite-vec-linux-x64/vec0.so";
const paths = [addon, wrapper, vector];
const expected = [
  { relPath: addon, sha256: "9e47f2d8d4a92fc4df830eac683e07c5f54507b7ebfbc1b4319d37353372b1db", size: 14 },
  { relPath: wrapper, sha256: "ef53683e64dcbafdcdb1aec21595aff5c9fc6481a1127aeeb495e9d8d4251d38", size: 16 },
  { relPath: vector, sha256: "75bd200030ea98cdded504ca2393da0640447303b5758b2c5cca7363c1cda57a", size: 15 },
];
function fixture() {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "v14-native-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of [[addon, "approved-addon"], [wrapper, "approved-wrapper"], [vector, "approved-vector"]]) {
    mkdirSync(dirname(join(root, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, path), content, { mode: 0o600 });
  }
  return root;
}

it("hashes the sorted fake native closure and accepts its exact pins", () => {
  const root = fixture();
  expect(hashNativeClosure(root, paths)).toEqual(expected);
  expect(() => verifyNativeClosure(root, expected)).not.toThrow();
});

it("holds when the native addon was swapped", () => {
  const root = fixture();
  writeFileSync(join(root, addon), "replacement", { mode: 0o600 });
  expect(() => verifyNativeClosure(root, expected)).toThrow("native-closure-mismatch");
});

it("holds on a symlinked native file", () => {
  const root = fixture();
  unlinkSync(join(root, addon));
  symlinkSync(join(root, wrapper), join(root, addon));
  expect(() => verifyNativeClosure(root, expected)).toThrow();
});

it("holds on a symlinked package directory", () => {
  const root = fixture(), dir = join(root, "node_modules/better-sqlite3/lib"), moved = join(root, "moved-lib");
  renameSync(dir, moved);
  symlinkSync(moved, dir);
  expect(() => verifyNativeClosure(root, expected)).toThrow();
});

it("holds on a path that escapes the installed tree", () => {
  const root = fixture();
  expect(() => hashNativeClosure(root, ["../outside.node"])).toThrow();
});

it("holds on hard-linked native files", () => {
  const root = fixture();
  linkSync(join(root, addon), join(root, "another-link"));
  expect(() => verifyNativeClosure(root, expected)).toThrow();
});

it("holds when a native file is group-writable", () => {
  const root = fixture();
  chmodSync(join(root, addon), 0o620);
  expect(() => verifyNativeClosure(root, expected)).toThrow();
});

it("holds on missing, duplicate or unsorted inputs", () => {
  const root = fixture();
  expect(() => hashNativeClosure(root, [addon, addon])).toThrow();
  expect(() => hashNativeClosure(root, [wrapper, addon])).toThrow();
  expect(() => hashNativeClosure(root, ["node_modules/missing.node"])).toThrow();
  const extra = [{ ...expected[0], unexpected: true }];
  expect(() => verifyNativeClosure(root, extra)).toThrow();
});
