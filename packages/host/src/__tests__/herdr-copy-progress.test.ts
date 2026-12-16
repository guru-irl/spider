import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, onTestFinished } from "vitest";
import type { RemoteCopyRequest, RemoteExecuteRequest, RemoteExecutionPort, RemoteResult } from "@spider/herdr";
import { withRemoteCopy } from "../herdr/copy.js";

const CHUNK_BYTES = 384 * 1024;
const machine = "copy.example.invalid";
const require = createRequire(import.meta.url);

type Progress = { transferredBytes: number; totalBytes: number };
type FixtureOptions = {
  fileWrite?: (path: string, bytes: Buffer) => Promise<void>;
  fileRead?: (path: string) => Promise<Buffer>;
  execute?: (request: RemoteExecuteRequest, normal: () => Promise<RemoteResult>) => Promise<RemoteResult>;
};

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "spider-copy-progress-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, "runtime");
  await mkdir(runtime);
  const normalExecute = async (request: RemoteExecuteRequest): Promise<RemoteResult> => {
    let stdout = "";
    runInNewContext(request.source.code, {
      Buffer,
      require,
      console: { log: (value: string) => { stdout += value + "\n"; } },
    });
    return {
      outcome: "exited", exitCode: 0, stdout, stderr: "", timedOut: false,
      remote: { jobId: "copy-progress" as never, machine: machine as never, address: null },
    };
  };
  const remote: RemoteExecutionPort = {
    execute: async request => options.execute ? options.execute(request, () => normalExecute(request)) : normalExecute(request),
  };
  const hc = {
    machines: async () => [{ name: machine, aliases: [], state: "connected" }],
    fileWrite: async (_on: string, path: string, bytes: Buffer) => options.fileWrite
      ? options.fileWrite(path, bytes) : writeFile(path, bytes),
    fileRead: async (_on: string, path: string) => options.fileRead ? options.fileRead(path) : readFile(path),
  };
  const configured = () => [{ name: machine, aliases: [], runtime: {
    directory: runtime, cwd: null, commands: {}, environment: {},
  } }] as never;
  const copy = withRemoteCopy(remote, hc as never, configured, () => join(root, "cleanup"));
  return { root, runtime, copy: copy.copy! };
}

function request(direction: "to" | "from", local: string, remote: string, onProgress?: (progress: Progress) => void,
  signal?: AbortSignal): RemoteCopyRequest {
  return { on: machine as never, owner: {} as never, direction, local, remote, signal,
    ...(onProgress ? { onProgress } : {}) } as RemoteCopyRequest;
}

describe("remote copy confirmed progress", () => {
  it.each([
    ["to", 0], ["to", 7], ["to", CHUNK_BYTES + 7],
    ["from", 0], ["from", 7], ["from", CHUNK_BYTES + 7],
  ] as const)("reports absolute cumulative bytes for a %s copy of %i bytes", async (direction, size) => {
    const f = await fixture();
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "destination.bin");
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 29 + 3) & 0xff;
    await writeFile(direction === "to" ? source : destination, bytes);
    const progress: Progress[] = [];
    const local = direction === "to" ? source : join(f.root, "download.bin");
    const remote = direction === "to" ? destination : destination;

    const result = await f.copy(request(direction, local, remote, update => progress.push(update)));

    const chunks = Math.ceil(size / CHUNK_BYTES);
    const expected = [{ transferredBytes: 0, totalBytes: size },
      ...Array.from({ length: chunks }, (_, index) => ({
        transferredBytes: Math.min(size, (index + 1) * CHUNK_BYTES), totalBytes: size,
      }))];
    expect(progress).toEqual(expected);
    expect(result).toMatchObject({ direction, bytes: size });
    expect(result.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    const copied = direction === "to" ? destination : local;
    expect(await readFile(copied)).toEqual(bytes);
  });

  it("keeps equal final counts in verifying state when the final digest fails", async () => {
    const original = Buffer.from("good");
    const f = await fixture({
      fileRead: async path => path.endsWith("chunk-0")
        ? Buffer.from(Buffer.from("evil").toString("base64")) : readFile(path),
    });
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "download.bin");
    await writeFile(source, original);
    const progress: Progress[] = [];

    await expect(f.copy(request("from", destination, source, update => progress.push(update))))
      .rejects.toMatchObject({ code: "copy-digest-mismatch" });

    expect(progress).toEqual([
      { transferredBytes: 0, totalBytes: original.length },
      { transferredBytes: original.length, totalBytes: original.length },
    ]);
    await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports only an acknowledged upload when cancellation stops the remaining chunks", async () => {
    const controller = new AbortController();
    let writes = 0;
    const f = await fixture({
      fileWrite: async (path, bytes) => {
        await writeFile(path, bytes);
        if (++writes === 1) controller.abort();
      },
    });
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "destination.bin");
    await writeFile(source, Buffer.alloc(CHUNK_BYTES + 1));
    const progress: Progress[] = [];

    await expect(f.copy(request("to", source, destination, update => progress.push(update), controller.signal)))
      .rejects.toMatchObject({ code: "aborted" });

    expect(progress).toEqual([
      { transferredBytes: 0, totalBytes: CHUNK_BYTES + 1 },
      { transferredBytes: CHUNK_BYTES, totalBytes: CHUNK_BYTES + 1 },
    ]);
    await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["without", false],
    ["with", true],
  ] as const)("preserves a confirmed exit-zero remote abort %s a progress callback", async (_label, withProgress) => {
    const controller = new AbortController();
    const receipt = "Remote process exited with code 0. Job copy-progress, terminal copy-terminal. "
      + "Follow with hc read copy-terminal; logs: stdout /copy/stdout; stderr /copy/stderr.";
    const f = await fixture({
      execute: async (request, normal) => {
        if (!request.source.code.includes("fs.openSync(dest")) return normal();
        controller.abort();
        return {
          outcome: "aborted", exitCode: 137, stdout: "", stderr: "", timedOut: false,
          remoteAbortInfo: receipt,
          remote: { jobId: "copy-progress" as never, machine: machine as never, address: null },
        };
      },
    });
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "destination.bin");
    await writeFile(source, "payload");

    await expect(f.copy(request("to", source, destination, withProgress ? () => {} : undefined, controller.signal)))
      .rejects.toMatchObject({ code: "remote-copy-failed", message: expect.stringContaining(receipt) });
  });

  it("keeps the uncertain abort warning when remote state is unknown", async () => {
    const controller = new AbortController();
    const f = await fixture({
      execute: async (request, normal) => {
        if (!request.source.code.includes("fs.openSync(dest")) return normal();
        controller.abort();
        return {
          outcome: "aborted", exitCode: 137, stdout: "", stderr: "", timedOut: false,
          remoteAbortInfo: "Remote process state unknown; it may still be running. Job copy-progress.",
          remote: { jobId: "copy-progress" as never, machine: machine as never, address: null },
        };
      },
    });
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "destination.bin");
    await writeFile(source, "payload");

    await expect(f.copy(request("to", source, destination, undefined, controller.signal)))
      .rejects.toMatchObject({ code: "remote-copy-uncertain",
        message: expect.stringMatching(/may still be running.*staging retained/is) });
  });

  it("does not count an upload whose acknowledgement was lost", async () => {
    const f = await fixture({ fileWrite: async () => { throw new Error("acknowledgement lost"); } });
    const source = join(f.root, "source.bin");
    const destination = join(f.root, "destination.bin");
    await writeFile(source, "payload");
    const progress: Progress[] = [];

    await expect(f.copy(request("to", source, destination, update => progress.push(update))))
      .rejects.toMatchObject({ code: "remote-copy-uncertain" });

    expect(progress).toEqual([{ transferredBytes: 0, totalBytes: 7 }]);
  });
});
