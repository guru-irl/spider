// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

export function resumeLaunchEnvironment(env: Readonly<NodeJS.ProcessEnv>, globalRoot: string): NodeJS.ProcessEnv {
  const node = localNodePath(globalRoot);
  if (node === process.execPath) return { ...env };
  return { ...env, PATH: env.PATH === undefined ? dirname(node) : `${env.PATH}${delimiter}${dirname(node)}` };
}

/** Only setup and hub install are strict; everything else falls back to its own Node. */
export function localNodePath(globalRoot: string, strict = false): string {
  if (process.platform !== 'darwin') return process.execPath;
  const root = resolve(globalRoot), link = join(root, 'node-bin'), node = join(link, 'node');
  try {
    const stat = lstatSync(link), directory = lstatSync(root), uid = process.getuid?.();
    if (link.includes(delimiter) || !directory.isDirectory() || (directory.mode & 0o077) !== 0 || !stat.isSymbolicLink() ||
        uid !== undefined && (directory.uid !== uid || stat.uid !== uid) || !statSync(node).isFile()) throw new Error('unsafe link');
    accessSync(node, constants.X_OK);
    if (strict && realpathSync(node) !== realpathSync(process.execPath)) throw new Error('different Node');
    return node;
  } catch (error) {
    if (!strict || (error as NodeJS.ErrnoException).code === 'ENOENT' && !lstatSync(link, { throwIfNoEntry: false })) return process.execPath;
    throw new Error(`Invalid ${link}: point it at a working Node bin directory, then run this command with that Node`);
  }
}
