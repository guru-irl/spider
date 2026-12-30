import { readFileSync } from 'node:fs';
import { processStartTime } from './process-identity.js';

/** Is this process running? "absent" needs proof: the system says it's gone, or it has ended and only waits for its parent. */
export function probeProcess(pid: number): { kind: 'live'; startIdentity: string } | { kind: 'absent' } | { kind: 'unknown' } {
  const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } };
  if (gone()) return { kind: 'absent' };
  const startIdentity = processStartTime(pid);
  if (startIdentity) return { kind: 'live', startIdentity };
  // It may have ended since the first look.
  return gone() || hasEnded(pid) ? { kind: 'absent' } : { kind: 'unknown' };
}
function hasEnded(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), end = stat.lastIndexOf(')');
    return stat.startsWith(`${pid} (`) && end >= `${pid} (`.length && stat.slice(end, end + 4) === ') Z ';
  } catch { return false; }
}
