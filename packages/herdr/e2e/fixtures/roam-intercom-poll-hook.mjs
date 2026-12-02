// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';

const [file, ...argv] = process.argv.slice(2);
const child = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
const exit = new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', resolve);
});
child.stdin.on('error', error => { if (error.code !== 'EPIPE') child.kill(); });
child.stdin.end(readFileSync(0));
const chunks = [];
for await (const chunk of child.stdout) chunks.push(chunk);
process.exitCode = (await exit) ?? 1;
let output = Buffer.concat(chunks);
let fault;
try { fault = JSON.parse(readFileSync(file, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
if (process.exitCode === 0 && fault) {
  const lines = output.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const target = lines.slice(1).find(op => op.kind === 'deliver' && op.message.id === fault.messageId);
  if (target && fault.kind === 'wrong-origin') {
    target.from.machineId = fault.machineId;
    output = Buffer.from(lines.map(line => `${JSON.stringify(line)}\n`).join(''));
  }
  if (target && fault.kind === 'hold-picked-up') {
    await new Promise((resolve, reject) => {
      const socket = createConnection(fault.socket);
      let reply = '';
      socket.once('error', reject);
      socket.once('connect', () => socket.write(`${JSON.stringify({ story: fault.story, gate: 'poll-picked-up',
        marker: target.message.id, step: 0, pid: process.pid })}\n`));
      socket.on('data', data => { reply += data; });
      socket.once('end', () => {
        if (JSON.parse(reply).type === 'release') resolve();
        else reject(new Error('The pick-up gate refused the release'));
      });
    });
  }
}
process.stdout.write(output);
