import { execFileSync } from "node:child_process";

// Query the kernel from a different PID. F_GETLK ignores the querying PID's
// own locks, and closing a raw fd in this PID would invalidate the test.
const query = `
import fcntl
import os
import struct
import sys

with open(sys.argv[1], 'rb') as source:
    if sys.platform == 'darwin':
        fmt = '@qqihh'
        request = struct.pack(fmt, 1073741826, 510, 0, fcntl.F_WRLCK, os.SEEK_SET)
        _, _, pid, kind, _ = struct.unpack(fmt, fcntl.fcntl(source, fcntl.F_GETLK, request))
    elif sys.platform.startswith('linux'):
        fmt = '@hhqqi4x'
        request = struct.pack(fmt, fcntl.F_WRLCK, os.SEEK_SET, 1073741826, 510, 0)
        kind, _, _, _, pid = struct.unpack(fmt, fcntl.fcntl(source, fcntl.F_GETLK, request))
    else:
        raise RuntimeError('Expected a Darwin or Linux flock ABI')
    print(pid if kind == fcntl.F_RDLCK else 0)
`;

export function mainSharedLockOwner(file: string): number {
  return Number(execFileSync("python3", ["-I", "-c", query, file], {
    encoding: "utf8", timeout: 3000, maxBuffer: 1024, stdio: ["ignore", "pipe", "pipe"],
  }).trim());
}
