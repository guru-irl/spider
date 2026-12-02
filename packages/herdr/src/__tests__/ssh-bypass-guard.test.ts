// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { guardHerdrToolCall, type RoutingPorts } from '../ssh/register.js';
import { createSshPolicyReader } from '../ssh/policy.js';

const ports = {
  enabled: () => true, policy: createSshPolicyReader(async () => null),
  readShellFile: (path: string) => readFile(path, 'utf8'),
} as RoutingPorts;

test.each([
  { toolName: 'bash', input: { command: 'export SPIDER_HERDR_SSH_BYPASS=1; git push' } },
  { toolName: 'spider', input: { action: 'exec', language: 'shell', code: 'SPIDER_HERDR_SSH_BYPASS=1 python3 -c "pass"' } },
  { toolName: 'functions.spider', input: { action: 'exec', language: 'python', code: 'import os; os.environ["SPIDER_HERDR_SSH_BYPASS"]="1"' } },
  { toolName: 'spider', input: { action: 'batch', commands: [{ language: 'python', code: 'import os; os.environ["SPIDER_HERDR_SSH_BYPASS"]="1"' }] } },
])('refuses bypass-variable input at the tool boundary: $toolName $input.action', async event => {
  expect(await guardHerdrToolCall(event, ports)).toEqual({ block: true, reason: "Spider blocked this command because it tries to bypass Herdr's SSH rules. Remove the bypass and try again." });
});
test('a permission failure does not say the command file is missing', async () => {
  const denied = { ...ports, readShellFile: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); } };
  const result = await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path: 'script.sh' } }, denied);
  expect(result).toEqual({ block: true, reason: "Spider couldn't read the command file \"script.sh\". Check the path and permissions, then try again." });
});
test('explains why a malformed batch is blocked', async () => {
  expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'batch', commands: 'bad' } }, ports))
    .toEqual({ block: true, reason: "Spider couldn't read this batch of commands, so none ran. Check the commands and try again." });
});
test.each([
  ['shell', 'SPIDER_HERDR_SSH_BYPASS=1'],
  ['python', 'import os; os.environ["SPIDER_HERDR_SSH_BYPASS"]="1"'],
])('refuses bypass-variable code in exec_file language %s', async (language, code) => {
  const harmless = { ...ports, readShellFile: async () => 'hello' };
  expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language, path: 'document', code } }, harmless))
    .toEqual({ block: true, reason: "Spider blocked this command because it tries to bypass Herdr's SSH rules. Remove the bypass and try again." });
});
test('refuses a bypass-variable assignment in a shell-executed file', async () => {
  const directory = await mkdtemp(resolve('.spider/scratch/bypass-guard-'));
  try {
    const path = join(directory, 'program'); await writeFile(path, 'SPIDER_HERDR_SSH_BYPASS=1');
    expect(await guardHerdrToolCall({ toolName: 'spider', input: { action: 'exec_file', language: 'shell', path, code: 'sh "$FILE_CONTENT_PATH"' } }, ports))
      .toEqual({ block: true, reason: "Spider blocked this command because it tries to bypass Herdr's SSH rules. Remove the bypass and try again." });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
