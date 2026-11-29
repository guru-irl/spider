import os
from pathlib import Path
import subprocess
import sys
import threading
import time

if os.environ.get('GITHUB_ACTIONS') != 'true' or len(sys.argv) < 2:
    raise SystemExit('Run this diagnostic only on GitHub Actions')

scratch = Path('.spider/scratch/tmp')
writer_count = int(os.environ.get('PAIR_WRITERS', '2'))
if writer_count not in (1, 2):
    raise SystemExit('Expected one or two writeback workers')
ready = threading.Barrier(writer_count + 1)
stop = threading.Event()
payload = b'x' * (512 * 1024)

def writer(number):
    counter, total, longest = 0, 0, 0
    path = scratch / f'pair-profile-writeback-{number}'
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        while not stop.is_set():
            os.pwrite(fd, payload, len(payload) * (counter % 64))
            start = time.perf_counter_ns()
            os.fsync(fd)
            elapsed = time.perf_counter_ns() - start
            total += elapsed
            longest = max(elapsed, longest)
            counter += 1
            if counter == 1:
                ready.wait(timeout=20)
    finally:
        os.close(fd)
        path.unlink()
        print(f'PAIR_PRESSURE writer={number} flushes={counter} mean_ms={total / max(1, counter) / 1e6:.2f} max_ms={longest / 1e6:.2f}', flush=True)

writers = [threading.Thread(target=writer, args=(i,)) for i in range(writer_count)]
for thread in writers:
    thread.start()
try:
    ready.wait(timeout=20)
    subprocess.run(['findmnt', '-T', str(scratch), '-o', 'TARGET,SOURCE,FSTYPE'], check=True)
    result = subprocess.run(sys.argv[1:])
finally:
    stop.set()
    for thread in writers:
        thread.join()
sys.exit(result.returncode)
