"""Temporary Linux CI diagnostic. Never use as a product test."""

import argparse
import json
import multiprocessing as mp
import os
from pathlib import Path
import resource
import subprocess
import time


TEST = "packages/memory/src/__tests__/worker-orphan.test.ts"
SCRATCH = Path(".spider/scratch/tmp/worker-orphan-io")
LIMITS_MS = (1, 2, 5, 10, 25, 50, 100, 250, 500, 1000)


def writer(path, stop, pipe):
    data = os.urandom(64 * 1024)
    bins = [0] * (len(LIMITS_MS) + 1)
    count, max_ns = 0, 0
    try:
        with path.open("wb", buffering=0) as f:
            while not stop.is_set():
                if count % 128 == 0:
                    f.seek(0)
                    f.truncate(0)
                f.write(data)
                start = time.monotonic_ns()
                os.fsync(f.fileno())
                elapsed = time.monotonic_ns() - start
                max_ns = max(max_ns, elapsed)
                bucket = next((i for i, ms in enumerate(LIMITS_MS) if elapsed < ms * 1_000_000), len(LIMITS_MS))
                bins[bucket] += 1
                count += 1
                if count == 1:
                    pipe.send("ready")
        usage = resource.getrusage(resource.RUSAGE_SELF)
        pipe.send((count, max_ns, bins, usage.ru_utime + usage.ru_stime))
    finally:
        pipe.close()


def pressure():
    with open("/proc/pressure/io", encoding="utf-8") as f:
        return {row.split()[0]: int(row.split()[-1].split("=")[1]) for row in f}


def run(label, writers, extra):
    print(f"ORPHAN-TRIAL {label} writers={writers}", flush=True)
    stop, children, samples = mp.Event(), [], []
    try:
        for i in range(writers):
            rx, tx = mp.Pipe(duplex=False)
            proc = mp.Process(target=writer, args=(SCRATCH / f"writer-{i}", stop, tx), daemon=True)
            proc.start()
            tx.close()
            children.append((proc, rx))
        ready_by = time.monotonic() + 30
        for proc, rx in children:
            if not rx.poll(max(0, ready_by - time.monotonic())) or rx.recv() != "ready":
                raise RuntimeError(f"Writer {proc.pid} did not complete its first fsync")
        before = pressure()
        start = time.monotonic_ns()
        result = subprocess.run(
            ["node_modules/.bin/vitest", "run", TEST, "--testNamePattern=^disconnect-event:", "--maxWorkers=1", "--reporter=verbose", *extra],
            env={**os.environ, "ORPHAN_IO_TRACE": "1"}, check=False,
        )
        end = time.monotonic_ns()
        after = pressure()
        stop.set()
        for proc, rx in children:
            if not rx.poll(10):
                raise RuntimeError(f"Writer {proc.pid} did not report its fsync metrics")
            samples.append(rx.recv())
            proc.join(10)
            if proc.exitcode != 0:
                raise RuntimeError(f"Writer {proc.pid} exited with {proc.exitcode}")
        print("ORPHAN-METRICS " + json.dumps({
            "trial": label, "start_ns": start, "end_ns": end,
            "status": result.returncode, "writers": len(samples),
            "fsync_count": sum(s[0] for s in samples),
            "fsync_max_ms": round(max((s[1] for s in samples), default=0) / 1e6, 3),
            "fsync_bins_lt_ms": [*LIMITS_MS, None],
            "fsync_bins": [sum(s[2][i] for s in samples) for i in range(len(LIMITS_MS) + 1)],
            "writer_cpu_s": round(sum(s[3] for s in samples), 3),
            "io_pressure_us": {k: after[k] - before[k] for k in after},
        }), flush=True)
        return result.returncode == 0
    finally:
        stop.set()
        for proc, rx in children:
            if proc.is_alive():
                proc.terminate()
            proc.join()
            rx.close()


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.uname().sysname != "Linux":
        raise SystemExit("The disk probe runs only on a Linux GitHub Actions runner")
    parser = argparse.ArgumentParser()
    parser.add_argument("--repeat", type=int, required=True, choices=range(1, 6))
    parser.add_argument("--writers", type=int, default=24, choices=range(1, 33))
    args = parser.parse_args()
    SCRATCH.mkdir(parents=True, exist_ok=True)
    subprocess.run(["findmnt", "-T", str(SCRATCH), "-o", "TARGET,SOURCE,FSTYPE"], check=True)
    print(f"Runner CPUs: {len(os.sched_getaffinity(0))}", flush=True)
    ok = True
    for i in range(1, args.repeat + 1):
        trials = [(f"control-{i}", 0), (f"disk-{i}", args.writers)]
        if i % 2 == 0:
            trials.reverse()
        for label, writers in trials:
            ok = run(label, writers, []) and ok
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
