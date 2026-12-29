import { expect, it, onTestFinished } from "vitest";
import { supportsIntercomCatalog } from "@spider/intercom/broker/resident-admission";
import { prerequisiteDiagnostics } from "../inventory";
import { healthyInventory } from "./bootstrap-fixture";

it.each([
  { version: "22.18.0", supported: false },
  { version: "22.19.0", supported: false },
  { version: "22.23.3", supported: false },
  { version: "22.23.4", supported: true },
  { version: "26.4.0", supported: true },
  { version: "22.24.0", supported: true },
  { version: "24.24.0", supported: false },
  { version: "26.3.9", supported: false },
  { version: "26.4.1", supported: true },
  { version: "26.15.1", supported: true },
  { version: "26.16.0-nightly20261220", supported: false },
  { version: "27.0.0", supported: false },
])("inventory and the broker agree on Node $version", ({ version, supported }) => {
  const original = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  onTestFinished(() => { Object.defineProperty(process.versions, "node", original); });
  Object.defineProperty(process.versions, "node", { value: version, configurable: true });
  const diagnostics = prerequisiteDiagnostics({ ...healthyInventory(), nodeVersion: version });
  expect(diagnostics.some(item => item.reason.startsWith("Node must"))).toBe(!supported);
  expect(supportsIntercomCatalog()).toBe(supported);
});

it("does not advertise catalog support when the built-in SQLite module is unavailable", () => {
  const version = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  const builtin = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")!;
  onTestFinished(() => {
    Object.defineProperty(process.versions, "node", version);
    Object.defineProperty(process, "getBuiltinModule", builtin);
  });
  Object.defineProperty(process.versions, "node", { value: "26.4.0", configurable: true });
  Object.defineProperty(process, "getBuiltinModule", { value: () => undefined, configurable: true });
  expect(supportsIntercomCatalog()).toBe(false);
});
