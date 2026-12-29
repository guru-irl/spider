// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export function resumeLaunchEnvironment(env: Readonly<NodeJS.ProcessEnv>, globalRoot: string): NodeJS.ProcessEnv {
  if (process.platform !== 'darwin') return { ...env };
  const bin = join(resolve(globalRoot), 'node-bin');
  try { lstatSync(bin); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...env }; throw error; }
  localNodePath(globalRoot, join(bin, 'node'));
  return { ...env, PATH: env.PATH === undefined ? bin : `${env.PATH}${delimiter}${bin}` };
}

export function localNodePath(globalRoot: string, execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'darwin') return execPath;
  const root = resolve(globalRoot), link = join(root, 'node-bin'), node = join(link, 'node');
  let stat;
  try { stat = lstatSync(link); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return execPath; throw error; }
  try {
    const directory = lstatSync(root), uid = process.getuid?.();
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || !stat.isSymbolicLink() ||
        uid !== undefined && (directory.uid !== uid || stat.uid !== uid) || !statSync(node).isFile()) throw new Error('unsafe link');
    accessSync(node, constants.X_OK);
    if (realpathSync(node) !== realpathSync(execPath)) throw new Error('different Node');
    return node;
  } catch {
    throw new Error(`Invalid ${link}: run setup under the Node selected by this link`);
  }
}
