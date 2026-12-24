import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { requestV0Read, v0SocketPath } from "../relocate/control-socket";

let root: string, server: Server, answer: (socket: Socket) => void;
const clients = new Set<Socket>();
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "v0s-")));
  const path = v0SocketPath(root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); chmodSync(dirname(path), 0o700);
  server = createServer(socket => { clients.add(socket); socket.on("error", () => {}); socket.once("data", () => answer(socket)); });
  await new Promise<void>(resolve => server.listen(path, resolve));
  chmodSync(path, 0o600);
});
afterEach(async () => {
  for (const socket of clients) socket.destroy();
  clients.clear();
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

it("leaves nothing on a signal shared by many reads", async () => {
  answer = socket => socket.end('{"version":1,"kind":"sample","result":7}\n');
  const lifetime = new AbortController();
  for (let i = 0; i < 20; i++) expect(await requestV0Read(root, "sample", {}, lifetime.signal)).toBe(7);
  await expect.poll(() => getEventListeners(lifetime.signal, "abort").length).toBe(0);
});

it("still ends an active read when the signal aborts", async () => {
  const asked = new Promise<void>(resolve => { answer = () => resolve(); });
  const lifetime = new AbortController();
  const read = requestV0Read(root, "sample", {}, lifetime.signal, { timeoutMs: 60_000, replyBytes: 1024 });
  await Promise.all([expect(read).rejects.toMatchObject({ name: "AbortError" }), asked.then(() => lifetime.abort())]);
  await expect(requestV0Read(root, "sample", {}, lifetime.signal)).rejects.toMatchObject({ name: "AbortError" });
  await expect(requestV0Read(root, "sample", {}, AbortSignal.abort(null))).rejects.toBeNull();
});
