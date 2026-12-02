// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

// The fixture installs this as the Node executable for one owned peer. Keep
// the real packed CLI and the Herdr route on both sides of the fault.
const [control, ...argv] = process.argv.slice(2);
const { cli, root, machineId, targetId, agent, directory } = JSON.parse(readFileSync(control, 'utf8'));
if (process.env.PI_CODING_AGENT_DIR !== agent || JSON.stringify(argv) !==
    JSON.stringify([cli, '--global-root', root, 'roam', 'agent', '--v0', 'intercom'])) {
  throw new Error('unexpected fixture agent invocation');
}
const child = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
const exit = new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', resolve);
});
// Retain the request kind and IDs, not its body, in the log. The packed agent
// still sees every byte, including the request selected for reply loss.
const input = readFileSync(0);
const wire = JSON.parse(input);
const request = wire.version === 2 ? wire.request : wire;
child.stdin.on('error', error => { if (error.code !== 'EPIPE') child.kill(); });
child.stdin.end(input);
const output = [];
for await (const chunk of child.stdout) output.push(chunk);
process.exitCode = (await exit) ?? 1;
const replyBytes = Buffer.concat(output);
const reply = process.exitCode === 0 ? JSON.parse(replyBytes) : null;
const delivered = reply?.version === 1 && reply.kind === 'socket_delivered' && reply.requestId === request.requestId &&
  reply.machineId === machineId && reply.id === request.message?.id;
let fault = null;
if (request.kind === 'deliver' && request.target.address.sessionId === targetId && delivered) {
  try {
    const consumed = join(directory, 'consumed');
    renameSync(join(directory, 'armed'), consumed);
    fault = readFileSync(consumed, 'utf8');
    if (fault !== 'drop' && fault !== 'wrong-id') throw new Error('Invalid acknowledgement fault');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
appendFileSync(join(directory, 'agent-calls.jsonl'), JSON.stringify({
  kind: request.kind, requestId: request.requestId, messageId: request.message?.id,
  targetId: request.target?.address.sessionId, reply: reply?.kind, correlatedDelivery: delivered, fault,
}) + '\n');
if (fault === 'wrong-id') process.stdout.write(`${JSON.stringify({ ...reply, id: 'unrelated-delivery' })}\n`);
else if (fault !== 'drop') process.stdout.write(replyBytes);
