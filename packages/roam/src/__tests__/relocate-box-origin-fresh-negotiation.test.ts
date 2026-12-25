import { boxBorn, HUB } from "./relocate-box-origin-linked-fixture";
import { expect, it, vi } from "vitest";
import { inspectRelocation } from "../relocate/check";

it.each(["check", "move"] as const)("includes the capability in %s discovery only after hello", async mode => {
  const { f, id } = await boxBorn();
  const sent: { kind: string; boxFoldersV1?: number }[] = [];
  const transport = f.hub.options.transport, exec = transport.exec.bind(transport);
  vi.spyOn(transport, "exec").mockImplementation(async (peer, argv, options) => {
    if (options.stdin) {
      const input = JSON.parse(options.stdin.toString());
      if (input.kind === "hello" || input.kind === "check-hello" || input.kind === "origin-find" || input.kind === "check-origin") sent.push(input);
    }
    return exec(peer, argv, options);
  });
  const result = mode === "check" ? await inspectRelocation(f.hub.options, id, null, HUB)
    : await f.hub.services.relocate({ sessionId: id, destinationMachine: HUB });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  const discovery = mode === "check" ? "check-origin" : "origin-find", hello = mode === "check" ? "check-hello" : "hello";
  expect(sent.filter(row => row.kind === discovery).every(row => row.boxFoldersV1 === 1)).toBe(true);
  expect(sent.findIndex(row => row.kind === hello)).toBeLessThan(sent.findIndex(row => row.kind === discovery));
}, 90_000);
