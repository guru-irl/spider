import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { trustedDirectory } from './trusted-directory';

export function executableDigest(file: string): string | null {
  if (!isAbsolute(file) || resolve(file) !== file || !trustedDirectory(dirname(file)) || realpathSync(file) !== file) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = fstatSync(fd, { bigint: true });
    if (!first.isFile() || first.nlink !== 1n || first.uid !== 0n && first.uid !== BigInt(process.getuid!()) ||
        (first.mode & 0o7022n) || !(first.mode & 0o111n) || first.size <= 0n || first.size > 256n * 1024n * 1024n) return null;
    const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(64 * 1024);
    let left = Number(first.size);
    while (left > 0) {
      const n = readSync(fd, chunk, 0, Math.min(left, chunk.length), null);
      if (!n) return null;
      hash.update(chunk.subarray(0, n)); left -= n;
    }
    const last = lstatSync(file, { bigint: true });
    if (last.ino !== first.ino || last.dev !== first.dev || last.ctimeNs !== first.ctimeNs || last.size !== first.size ||
        last.mode !== first.mode || realpathSync(file) !== file) return null;
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
