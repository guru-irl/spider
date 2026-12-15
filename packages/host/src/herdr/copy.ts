// SPDX-License-Identifier: MIT
import { constants as fileFlags } from 'node:fs';
import { open, realpath, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import type { HcClient, HerdrConfig, RemoteCopyRequest, RemoteCopyResult, RemoteExecutionPort } from '@spider/herdr';
import { HerdrError } from '@spider/herdr/client/parse';
import { isPrivateLaunchPath } from '@spider/herdr/sessions/launch-path';
import { resolveMachine } from './machine.js';
import { deferCopyCleanup, retryCopyCleanups } from './copy-cleanup.js';

// hc file read is text-only and bounded. Base64 chunks fit under its reply limit.
const CHUNK_BYTES = 384 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const literal = (value: unknown) => JSON.stringify(value);
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new HerdrError('aborted', 'File copy was aborted'); };

type Metadata = { bytes: number; mode: number; sha256: string; parts: number };
function metadata(value: unknown): Metadata {
  const item = value as Partial<Metadata> | null;
  if (!item || !Number.isSafeInteger(item.bytes) || item.bytes! < 0 || item.bytes! > MAX_BYTES || !Number.isInteger(item.mode) || item.mode! < 0 || item.mode! > 0o7777 || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256) || item.parts !== Math.ceil(item.bytes! / CHUNK_BYTES)) throw new HerdrError('copy-metadata-invalid', 'Remote file metadata is invalid');
  return item as Metadata;
}

async function localSource(path: string, onSize: (bytes: number) => void): Promise<{ bytes: Buffer; mode: number }> {
  const file = await open(path, fileFlags.O_RDONLY | (fileFlags.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new HerdrError('copy-source-invalid', 'The source must be a regular file no larger than 64 MiB');
    onSize(info.size);
    const bytes = Buffer.alloc(info.size); let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) throw new HerdrError('copy-source-changed', 'The source changed while it was read');
      offset += read.bytesRead;
    }
    return { bytes, mode: info.mode & 0o7777 };
  } finally { await file.close(); }
}

/** One caller-visible copy. Intermediate chunks stay in a private remote runtime directory. */
export function withRemoteCopy(remote: RemoteExecutionPort, hc: HcClient, configured: () => HerdrConfig['machines'], cleanupRoot: () => string): RemoteExecutionPort {
  return { ...remote, async copy(request: RemoteCopyRequest): Promise<RemoteCopyResult> {
    cancelled(request.signal);
    const sourcePath = request.direction === 'to' ? await realpath(request.local) : posix.normalize(request.remote);
    if (isPrivateLaunchPath(sourcePath)) throw new HerdrError('private-launch-copy', 'Private launch records never leave their machine');
    const selected = await resolveMachine(hc, configured(), request.on);
    const remoteRoot = selected.machine.runtime.directory;
    try { await retryCopyCleanups(hc, selected.on, remoteRoot, cleanupRoot()); } catch { /* Retry later; do not fail a new copy. */ }
    const stage = posix.join(remoteRoot, `.copy-${randomBytes(16).toString('hex')}`);
    let cleanupSafe = true;
    const transport = async <T>(step: string, operation: () => Promise<T>): Promise<T> => {
      try { return await operation(); }
      catch (error) {
        cleanupSafe = false;
        const detail = error instanceof Error ? ` ${error.message.slice(0, 200)}` : '';
        throw new HerdrError('remote-copy-uncertain', `Remote copy ${step} may still be running; do not retry before checking it. Staging retained at ${stage}.${detail}`);
      }
    };
    const run = async (code: string, signal?: AbortSignal): Promise<string> => {
      const result = await transport('step', () => remote.execute({ on: selected.on, owner: request.owner, source: { kind: 'code', language: 'javascript', code }, signal }));
      if (result.outcome === 'unknown' || result.outcome === 'timeout' || result.backgrounded || result.outcome === 'aborted' && result.remoteAbortInfo?.includes('state unknown')) cleanupSafe = false;
      if (!cleanupSafe) throw new HerdrError('remote-copy-uncertain', `Remote copy step ${result.remote.jobId} may still be running; do not retry before checking it. Staging retained at ${stage}.`);
      if (result.outcome === 'aborted' && signal?.aborted) cancelled(signal);
      if (result.outcome !== 'exited' || result.exitCode !== 0) throw new HerdrError('remote-copy-failed', `Remote copy step failed: ${(result.remoteAbortInfo || result.stderr || result.outcome).slice(0, 1000)}`);
      return result.stdout.trim();
    };
    let staged = false, copiedResult: RemoteCopyResult | undefined;
    try {
      await run(`require('node:fs').mkdirSync(${literal(stage)}, { mode: 0o700 });`, request.signal);
      staged = true;
      if (request.direction === 'to') {
        const source = await localSource(request.local, totalBytes => request.onProgress?.({ transferredBytes: 0, totalBytes }));
        const sha256 = digest(source.bytes), parts = Math.ceil(source.bytes.length / CHUNK_BYTES);
        let transferred = 0;
        for (let i = 0; i < parts; i++) {
          cancelled(request.signal);
          const bytes = source.bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
          await transport('chunk upload', () => hc.fileWrite(selected.on, posix.join(stage, `chunk-${i}`), Buffer.from(bytes.toString('base64'))));
          transferred += bytes.length;
          request.onProgress?.({ transferredBytes: transferred, totalBytes: source.bytes.length });
        }
        cancelled(request.signal);
        const script = `const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');const stage=${literal(stage)},dest=${literal(request.remote)},parts=${parts},size=${source.bytes.length},mode=${source.mode},want=${literal(sha256)};let fd,created=false;try{fd=fs.openSync(dest,'wx',mode);created=true;const hash=crypto.createHash('sha256');let total=0;for(let i=0;i<parts;i++){const text=fs.readFileSync(path.join(stage,'chunk-'+i),'utf8'),b=Buffer.from(text,'base64');if(b.toString('base64')!==text)throw Error('Invalid copy chunk');fs.writeFileSync(fd,b);hash.update(b);total+=b.length}if(total!==size||hash.digest('hex')!==want)throw Error('Copy digest mismatch');fs.fchmodSync(fd,mode);fs.closeSync(fd);fd=undefined;console.log(JSON.stringify({bytes:size,mode,sha256:want,parts}));}catch(e){if(fd!==undefined)fs.closeSync(fd);if(created)fs.unlinkSync(dest);throw e}`;
        const copied = metadata(JSON.parse(await run(script, request.signal)));
        return copiedResult = { direction: 'to', machine: selected.on, source: request.local, destination: request.remote, bytes: copied.bytes, mode: copied.mode, sha256: copied.sha256 };
      }
      const script = `const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');const stage=${literal(stage)},source=${literal(request.remote)};const privateLaunchPath=${isPrivateLaunchPath.toString()};if(privateLaunchPath(fs.realpathSync(source)))throw Error('Private launch records never leave their machine');const stat=fs.statSync(source);if(!stat.isFile()||stat.size>${MAX_BYTES})throw Error('Source must be a regular file no larger than 64 MiB');const data=fs.readFileSync(source);if(data.length>${MAX_BYTES})throw Error('Source is too large');const parts=Math.ceil(data.length/${CHUNK_BYTES});for(let i=0;i<parts;i++)fs.writeFileSync(path.join(stage,'chunk-'+i),data.subarray(i*${CHUNK_BYTES},(i+1)*${CHUNK_BYTES}).toString('base64'),{mode:0o600});console.log(JSON.stringify({bytes:data.length,mode:stat.mode&0o7777,sha256:crypto.createHash('sha256').update(data).digest('hex'),parts}));`;
      const info = metadata(JSON.parse(await run(script, request.signal)));
      request.onProgress?.({ transferredBytes: 0, totalBytes: info.bytes });
      const file = await open(request.local, 'wx', 0o600); let complete = false;
      try {
        const hash = createHash('sha256'); let total = 0;
        for (let i = 0; i < info.parts; i++) {
          cancelled(request.signal);
          const text = (await transport('chunk download', () => hc.fileRead(selected.on, posix.join(stage, `chunk-${i}`)))).toString();
          const bytes = Buffer.from(text, 'base64');
          if (bytes.toString('base64') !== text || bytes.length > CHUNK_BYTES || total + bytes.length > info.bytes) throw new HerdrError('copy-chunk-invalid', 'Remote copy chunk is invalid');
          await file.writeFile(bytes); hash.update(bytes); total += bytes.length;
          request.onProgress?.({ transferredBytes: total, totalBytes: info.bytes });
        }
        if (total !== info.bytes || hash.digest('hex') !== info.sha256) throw new HerdrError('copy-digest-mismatch', 'File copy digest does not match');
        await file.chmod(info.mode); complete = true;
      } finally { await file.close(); if (!complete) await unlink(request.local).catch(() => {}); }
      return copiedResult = { direction: 'from', machine: selected.on, source: request.remote, destination: request.local, bytes: info.bytes, mode: info.mode, sha256: info.sha256 };
    } finally {
      if (staged && cleanupSafe) {
        try { await run(`require('node:fs').rmSync(${literal(stage)}, { recursive: true, force: true });`); }
        catch (error) {
          // The transfer is no longer using the stage; a sibling marker cannot follow a replaced stage symlink.
          let scheduled = false;
          try { scheduled = await deferCopyCleanup(hc, selected.on, remoteRoot, stage, cleanupRoot()); } catch { /* Report the retained path below. */ }
          if (copiedResult) copiedResult.note = scheduled ? 'Staging cleanup deferred.' : `Staging cleanup could not be scheduled; retained at ${stage}.`;
          else throw new HerdrError('copy-cleanup-failed', `File copy failed and staging cleanup failed at ${stage}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } };
}
