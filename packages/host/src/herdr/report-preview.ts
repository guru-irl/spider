// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import type { ReportAdapters } from '../reports.js';

const RESPONSE_LIMIT = 1024;
const DEADLINE_MS = 12_000;

/**
 * Send {id, sha256}\n and accept one {status}\n frame within twelve seconds.
 * The frame has at most 1024 bytes and status is opened or unavailable.
 * The service owns private socket permissions, confirmation, binding, expiry
 * and the Firefox launch; this client never exposes or opens an address.
 */
export function localReportPreview(globalRoot: string): NonNullable<ReportAdapters['openPreview']> {
  const path = join(globalRoot, 'reports-preview.sock');
  return key => new Promise(resolve => {
    let socket: Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let response = Buffer.alloc(0);
    const finish = (status: 'opened' | 'unavailable') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket?.destroy();
      resolve(status);
    };
    try {
      socket = createConnection(path);
      socket.on('error', () => finish('unavailable'));
      socket.on('close', () => finish('unavailable'));
      socket.on('connect', () => socket!.write(JSON.stringify({ id: key.id, sha256: key.sha256 }) + '\n'));
      socket.on('data', (chunk: Buffer) => {
        const newline = chunk.indexOf(10);
        const frame = newline < 0 ? chunk : chunk.subarray(0, newline);
        if (response.length + frame.length > RESPONSE_LIMIT) return finish('unavailable');
        response = Buffer.concat([response, frame]);
        if (newline < 0) return;
        try {
          const reply: unknown = JSON.parse(response.toString('utf8'));
          if (reply && typeof reply === 'object' && !Array.isArray(reply) &&
              Object.keys(reply).length === 1 && Object.hasOwn(reply, 'status') && 'status' in reply &&
              (reply.status === 'opened' || reply.status === 'unavailable')) return finish(reply.status);
        } catch { /* Treat all malformed replies as unavailable. */ }
        finish('unavailable');
      });
      timer = setTimeout(() => finish('unavailable'), DEADLINE_MS);
    } catch { finish('unavailable'); }
  });
}
