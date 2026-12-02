// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Disposable, Owner, ExecutionEnvironmentPolicy } from '../contracts.js';
import { ordinaryExecutionEnvironment } from './shim.js';
import { parseFailureDecision, type SshPolicy } from './policy.js';
import { shellCommands, commandName } from './parse.js';
import { HERDR_NOTICES } from '../notices.js';
export interface RoutingPorts {
  policy: SshPolicy; environmentPolicy: ExecutionEnvironmentPolicy; currentOwner(ctx: ExtensionContext): Owner | null;
  createBashTool: typeof import('@earendil-works/pi-coding-agent').createBashTool;
  createLocalBashOperations: typeof import('@earendil-works/pi-coding-agent').createLocalBashOperations;
  readShellFile(path: string, on?: string): Promise<string>;
  enabled(): boolean; reportDisabled?(reason: string): void; start?(): Promise<void>; stop?(): void | Promise<void>;
}
export type HerdrToolGuard = (event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block: true; reason: string } | undefined>;
const shell = (language: unknown) => ['shell', 'bash', 'sh', 'zsh'].includes(String(language).toLowerCase());
function setsProgramBypass(code: string): boolean {
  const assignment = /\b(?:SPIDER_HERDR_SSH_BYPASS|process\.env\.SPIDER_HERDR_SSH_BYPASS|(?:os\.)?environ\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\]|process\.env\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\]|ENV\s*\[\s*['"]SPIDER_HERDR_SSH_BYPASS['"]\s*\])\s*=(?!=)/;
  // Scan in source order: a quoted example or comment is consumed before its contents can match.
  const inert = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\//;
  const tokens = new RegExp(`${inert.source}|(${assignment.source})`, 'gi');
  return [...code.matchAll(tokens)].some(match => match[1] !== undefined);
}
function setsShellBypass(code: string): boolean {
  const wordsSet = (words: string[]): boolean => {
    let index = 0;
    while (/^[A-Za-z_]\w*=/.test(words[index] ?? '')) {
      if (/^SPIDER_HERDR_SSH_BYPASS=/i.test(words[index++])) return true;
    }
    const name = commandName(words[index++]), rest = words.slice(index);
    if (['export', 'readonly', 'declare', 'typeset'].includes(name)) {
      const printing = rest.some(word => /^-[^-]*p/.test(word));
      return rest.some(word => printing ? /^SPIDER_HERDR_SSH_BYPASS=/i.test(word) : /^SPIDER_HERDR_SSH_BYPASS(?:=|$)/i.test(word));
    }
    if (['env', 'command', 'exec', 'sudo', 'then', 'do', 'if', 'elif', 'while', 'until', '!'].includes(name)) {
      const operands = name === 'env' ? ['-u', '--unset', '-C', '--chdir'] : name === 'sudo' ? ['-u', '-g', '-h', '-p'] : name === 'exec' ? ['-a'] : [];
      while (rest[0]?.startsWith('-')) { const flag = rest.shift()!; if (operands.includes(flag)) rest.shift(); if (flag === '--') break; }
      return wordsSet(rest);
    }
    if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name)) {
      const option = rest.findIndex(word => /^-[^-]*c/.test(word));
      return option >= 0 && rest[option + 1] !== undefined && setsShellBypass(rest[option + 1]);
    }
    if (/^(?:python[\d.]*|node|ruby|perl)$/.test(name)) {
      const option = rest.findIndex(word => ['-c', '-e', '--eval'].includes(word));
      return option >= 0 && rest[option + 1] !== undefined && setsProgramBypass(rest[option + 1]);
    }
    return false;
  };
  try { return shellCommands(code, false).some(wordsSet); }
  catch (error) { return parseFailureDecision(code, error).kind === 'refuse'; }
}
const setsBypass = (code: string, language: unknown) => /SPIDER_HERDR_SSH_BYPASS/i.test(code) && (shell(language) ? setsShellBypass(code) : setsProgramBypass(code));

const shellNames = ['sh', 'bash', 'zsh', 'dash', 'ksh'];
type UnsafeHcRun = { machine: string } | { trailing: true };
function watchCode(command: string[], start: number): string {
  let i = start + 1;
  while (command[i]?.startsWith('-')) {
    const flag = command[i++];
    if (flag === '--') break;
    if (['-n', '--interval'].includes(flag)) i++;
  }
  return command.slice(i).join(' ');
}
function codeMayRunFile(code: string, depth = 0): boolean {
  if (depth > 64) throw new Error('Shell nesting too deep');
  const readers = ['grep', 'awk', 'cat', 'sed', 'echo', 'printf'];
  return shellCommands(code).some(command => {
    const words = readers.includes(commandName(command[0])) ? command.slice(0, 1) : command;
    return words.some((word, index) => {
      const name = commandName(word);
      if ([...shellNames, 'source', '.', 'eval'].includes(name)) return true;
      return name === 'watch' && codeMayRunFile(watchCode(words, index), depth + 1);
    });
  });
}

// Start terminals on another machine with --no-parent. Put the flag right after
// hc run, before the task name or --.
function unsafeHcRun(code: string, depth = 0): UnsafeHcRun | undefined {
  if (depth > 64) throw new Error('Shell nesting too deep');
  const commands = shellCommands(code);
  // Parse complete line groups separately so a shell in a later command does
  // not turn an earlier data document into code. Incomplete documents and
  // quoted or continued lines stay in the same group.
  const inspected = [...commands];
  let group = '', waitingFor: string | undefined;
  const hasWrappedShell = commands.some(command => command.slice(1).some(word => shellNames.includes(commandName(word))));
  for (const line of hasWrappedShell && code.includes('<<') ? code.match(/[^\n]*\n|[^\n]+$/g) ?? [] : []) {
    group += line;
    if (waitingFor !== undefined && line.replace(/^\t+/, '').replace(/\n$/, '') !== waitingFor) continue;
    waitingFor = undefined;
    if (/(?:^|[^\\])(?:\\\\)*\\\n$/.test(group)) continue;
    let parts: string[][];
    try { parts = shellCommands(group); }
    catch (error) {
      const match = error instanceof Error ? /^Unterminated here-document (.+)$/.exec(error.message) : null;
      if (match) { try { waitingFor = JSON.parse(match[1]); } catch { /* Wait for another complete line. */ } }
      continue;
    }
    const wrappedShell = parts.some(command => command.slice(1).some(word => shellNames.includes(commandName(word))));
    if (wrappedShell && group.includes('<<')) {
      inspected.push(...shellCommands(group, true, true));
      // The parser treats a substitution's output as code under eval, which
      // also exposes documents belonging to commands inside the substitution.
      if (group.includes('$(') || group.includes('`')) inspected.push(...shellCommands('eval ' + group, true, true).slice(1));
      // Expose here-string operands as words; the original parse validates
      // the redirection and quotes before this supplemental pass.
      let marker = '__herdr_here_string_operand__';
      while (group.includes(marker)) marker += '_';
      for (const command of shellCommands(group.replaceAll('<<<', ` ${marker} `))) {
        for (let index = 0; index < command.length; index++) {
          if (command[index] === marker && command.slice(0, index).some(word => shellNames.includes(commandName(word))) && command[index + 1] !== undefined) {
            const result = unsafeHcRun(command[index + 1], depth + 1);
            if (result) return result;
          }
        }
      }
    }
    group = '';
  }
  for (const command of inspected) {
    for (let start = 0; start < command.length; start++) {
      const name = commandName(command[start]);
      let nested: string | undefined;
      if (shellNames.includes(name)) {
        const option = command.findIndex((word, index) => index > start && /^-[^-]*c/.test(word));
        if (option >= 0) nested = command[option + 1];
      } else if (name === 'eval') nested = command.slice(start + 1).join(' ');
      else if (name === 'watch') nested = watchCode(command, start);
      if (nested) {
        const result = unsafeHcRun(nested, depth + 1);
        if (result) return result;
      }
      if (!['hc', 'herdr-core'].includes(name)) continue;
      let i = start + 1;
      while (command[i] === '--json') i++;
      if (command[i++] !== 'run') continue;
      let machine: string | undefined, safe = false, trailing = false, trailingOn = false;
      for (; i < command.length; i++) {
        const word = command[i];
        if (word === '--') { trailing = true; continue; }
        if (!word.startsWith('-')) { trailing = true; continue; }
        const [flag, ...equals] = word.split('=');
        const hasValue = ['--on', '--parent', '--name', '--cwd', '--label', '--timeout'].includes(flag);
        const value = hasValue ? (equals.length ? equals.join('=') : command[++i]) : undefined;
        if (flag === '--on' && value) { if (trailing) trailingOn = true; else machine = value; }
        if (!trailing && (flag === '--no-parent' || flag === '--parent' && value && !value.startsWith('-'))) safe = true;
      }
      if (!safe && machine !== undefined) return { machine };
      if (!safe && trailingOn) return { trailing: true };
    }
  }
}

export async function guardHerdrToolCall(event: { toolName: string; input: Record<string, unknown> }, ports: RoutingPorts): Promise<{ block: true; reason: string } | undefined> {
  const routingEnabled = ports.enabled();
  const input = event.input;
  if (event.toolName !== 'bash' && !['spider', 'functions.spider'].includes(event.toolName)) return;
  const block = (reason: string) => ({ block: true as const, reason });
  try {
    const bypassRefusal = () => block(HERDR_NOTICES.sshBypass.text);
    const codes: string[] = [];
    if (event.toolName === 'bash') {
      const code = String(input.command ?? ''); if (routingEnabled && setsBypass(code, 'shell')) return bypassRefusal(); codes.push(code);
    } else if (input.action === 'exec') {
      const code = String(input.code ?? ''); if (routingEnabled && setsBypass(code, input.language)) return bypassRefusal(); if (shell(input.language)) codes.push(code);
    }
    else if (input.action === 'exec_file') {
      const code = String(input.code ?? '');
      if (routingEnabled && setsBypass(code, input.language)) return bypassRefusal();
      if (shell(input.language)) codes.push(code);
      let runsFile = false;
      if (shell(input.language)) {
        try { runsFile = codeMayRunFile(code); }
        catch { runsFile = true; }
      }
      if (routingEnabled || runsFile) {
        if (typeof input.path !== 'string') return block(HERDR_NOTICES.sshPath.text);
        let file: string;
        try { file = await ports.readShellFile(input.path, typeof input.on === 'string' ? input.on : undefined); }
        catch (error) {
          const file = JSON.stringify(input.path.slice(0, 1000));
          const machine = typeof input.on === 'string' ? ` on ${JSON.stringify(input.on.slice(0, 200))}` : '';
          const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
          const missing = code === 'ENOENT' || code === 'not_found' || error instanceof Error && /\bENOENT\b|no such file/i.test(error.message);
          return block((missing ? HERDR_NOTICES.sshFileMissing.text : HERDR_NOTICES.sshFile.text).replace('<file>', file + machine));
        }
        if (runsFile) {
          if (routingEnabled && setsBypass(file, 'shell')) return bypassRefusal();
          codes.push(file);
        }
      }
    } else if (input.action === 'batch') {
      if (!Array.isArray(input.commands)) return routingEnabled ? block(HERDR_NOTICES.sshBatch.text) : undefined;
      for (const entry of input.commands) {
        if (!entry || typeof entry !== 'object') { if (routingEnabled) return block(HERDR_NOTICES.sshBatch.text); continue; }
        const code = String(entry.code ?? ''); if (routingEnabled && setsBypass(code, entry.language)) return bypassRefusal();
        if (shell(entry.language)) codes.push(code);
      }
    }
    for (const code of codes) {
      let hc: UnsafeHcRun | undefined;
      try { hc = unsafeHcRun(code); }
      catch {
        if (/\b(?:hc|herdr-core)\b/i.test(code)) return block("Can't parse this command to check its hc run use. Start terminals on another machine with --no-parent. Put --no-parent right after hc run, before the task name or --.");
      }
      if (hc && 'trailing' in hc) return block('An --on after the task name may belong to the program. Put hc flags right after hc run, before the task name or --.');
      if (hc && 'machine' in hc) {
        const machine = hc.machine.slice(0, 200).replace(/[^a-zA-Z0-9._:-]/g, '?');
        return block(`Start terminals on another machine with --no-parent. Put --no-parent right after hc run, before the task name or --. Or use spider exec with on:${machine}, or hc exec --on ${machine}.`);
      }
      if (routingEnabled) {
        const result = await ports.policy.checkShell(code); if (result.kind === 'refuse') return block(result.reason);
      }
    }
  } catch { return block(HERDR_NOTICES.sshUnclear.text); }
}
export function registerHerdrRouting(pi: ExtensionAPI, ports: RoutingPorts): Disposable {
  let disposed = false;
  const environment: ExecutionEnvironmentPolicy = env => process.env.PI_SUBAGENT_CHILD === '1' && !ports.enabled() ? ordinaryExecutionEnvironment(env) : ports.environmentPolicy(env);
  const bash = ports.createBashTool(process.cwd(), { spawnHook: context => ({ ...context, env: { ...environment(context.env) } }) });
  pi.registerTool({ ...bash, async execute(id, params, signal, onUpdate, ctx) {
    // Resolve cwd from this call rather than the extension's loading directory.
    const local = ports.createBashTool(ctx.cwd, { spawnHook: context => ({ ...context, env: { ...environment(context.env) } }) });
    return local.execute(id, params, signal, onUpdate);
  } });
  const unsubscribe = [
    pi.on('user_bash', async event => {
      const refusal = await guardHerdrToolCall({ toolName: 'bash', input: { command: event.command } }, ports);
      if (refusal) return { result: { output: refusal.reason, exitCode: 126, cancelled: false, truncated: false } };
      const local = ports.createLocalBashOperations();
      return { operations: { exec: (command, cwd, options) => local.exec(command, cwd, { ...options, env: { ...environment(options.env ?? process.env) } }) } };
    }),
    pi.on('session_start', async () => { if (!disposed && ports.enabled()) await ports.start?.(); }),
    pi.on('session_shutdown', async () => { await ports.stop?.(); }),
  ];
  return { async dispose() { if (disposed) return; disposed = true; for (const off of unsubscribe) off(); await ports.stop?.(); } };
}
