import { readFileSync } from 'node:fs';
import { processStartTime } from './process-identity.js';

/** Is this process running? "absent" needs proof: the system says it's gone, or it has ended and only waits for its parent. */
export function probeProcess(pid: number): { kind: 'live'; startIdentity: string } | { kind: 'absent' } | { kind: 'unknown' } {
  const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; } };
  if (gone()) return { kind: 'absent' };
  const startIdentity = processStartTime(pid);
  if (startIdentity) return { kind: 'live', startIdentity };
  const zombie = process.platform === 'linux' ? readZombie(pid) : null;
  // Only the main thread has ended. Another one may still be finishing a write.
  if (zombie && zombie.threads !== '1') return { kind: 'live', startIdentity: zombie.startIdentity };
  // Look again last: its parent may have collected it by now.
  return zombie || gone() ? { kind: 'absent' } : { kind: 'unknown' };
}
function readZombie(pid: number): { startIdentity: string; threads: string } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' && fields[19] ? { startIdentity: `linux:${fields[19]}`, threads: fields[17] } : null;
  } catch { return null; }
}
