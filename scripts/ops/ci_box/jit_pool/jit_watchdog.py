#!/usr/bin/env python3
"""Wall-time watchdog for one JIT job (R20-8, #1024). Used by jit_launcher.sh (user `runner`).

    jit_watchdog.py [--max-wall SECONDS] [--control-file F] [--on-timeout "docker kill NAME"]
                    [--grace S] -- CMD ARGS...

Runs CMD in its own session and polls it. The wall clock starts when the runner prints its job-start
line ("Running job: <name>", JOB_START_MARKER) on stdout or stderr, not when the runner process
starts: a JIT runner may wait idle for a job for a long time, and that idle time never counts
(#965: idle runners were killed at 1110 s and a job picked up late got only seconds). Both streams
are passed through unchanged (the launcher log keeps the runner output). If the marker never
appears, the command runs uncapped: the runner exits by itself after its one job. When the job is
still running after the max wall time it runs the optional --on-timeout command (the light slot needs `docker kill`: killing the docker client
would leave the container, and the job, running), then sends SIGTERM to the process group and
SIGKILL after --grace seconds. Exit code: the command's own, or 124 on timeout (as coreutils
timeout). Stdlib only. It never prints the command line or environment (the JIT config travels in
the environment).

Default max wall time: DEFAULT_MAX_WALL_S = 1110 s = the longest real job among the last 20
completed runs on 2026-11-23 (739 s, "M1 gate (Playwright)", on a JIT runner) + 50%.
Override order: --max-wall, env JIT_MAX_WALL_S, --control-file content, default.
"""
from __future__ import annotations

import argparse
import os
import shlex
import signal
import subprocess
import sys
import threading
import time

DEFAULT_MAX_WALL_S = 1110
MIN_MAX_WALL_S = 60  # a typo (e.g. 5) must not kill every job at once
EXIT_TIMEOUT = 124
# Printed by the GitHub Actions runner when it takes a job ("2026-11-30 04:04:43Z: Running job: Semgrep").
JOB_START_MARKER = b"Running job:"


def resolve_max_wall(cli=None, env=None, control_value=None, default=DEFAULT_MAX_WALL_S) -> int:
    """First valid positive integer of: CLI, env, control-file text, default.
    Values below MIN_MAX_WALL_S are clamped up; garbage falls through to the next source."""
    for raw in (cli, env, control_value):
        if raw is None:
            continue
        try:
            v = int(str(raw).strip())
        except ValueError:
            continue
        if v > 0:
            return max(v, MIN_MAX_WALL_S)
    return default


def read_control(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read(32)
    except OSError:
        return None


def expired(started: float, now: float, max_wall: float) -> bool:
    """True once the job has run strictly longer than max_wall."""
    return (now - started) > max_wall


def _signal_group(proc, sig) -> None:
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


class JobClock:
    """Records the time of the first job-start marker seen on any stream (thread-safe)."""

    def __init__(self, clock):
        self._clock = clock
        self._lock = threading.Lock()
        self.started = None

    def mark(self) -> bool:
        with self._lock:
            if self.started is not None:
                return False
            self.started = self._clock()
            return True


def pump(src_fd: int, dst_fd: int, job: JobClock, marker: bytes = JOB_START_MARKER, chunk: int = 65536) -> None:
    """Copy src to dst byte for byte until EOF; mark the job clock on the first marker.
    Keeps the last len(marker)-1 bytes so a marker split across two reads is still found."""
    tail = b""
    while True:
        try:
            data = os.read(src_fd, chunk)
        except OSError:
            break
        if not data:
            break
        try:
            os.write(dst_fd, data)
        except OSError:
            pass
        if job.started is None:
            if marker in tail + data and job.mark():
                print("jit-watchdog: job started, wall clock running", file=sys.stderr, flush=True)
            tail = (tail + data)[-(len(marker) - 1):] if len(marker) > 1 else b""
    try:
        os.close(src_fd)
    except OSError:
        pass


def run(cmd, max_wall, on_timeout=None, grace=10.0, poll=1.0, clock=time.monotonic, sleep=time.sleep,
        marker=JOB_START_MARKER, out_fd=None, err_fd=None) -> int:
    out_fd = sys.stdout.fileno() if out_fd is None else out_fd
    err_fd = sys.stderr.fileno() if err_fd is None else err_fd
    job = JobClock(clock)
    proc = subprocess.Popen(cmd, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    pumps = []
    for stream, dst in ((proc.stdout, out_fd), (proc.stderr, err_fd)):
        t = threading.Thread(target=pump, args=(os.dup(stream.fileno()), dst, job, marker), daemon=True)
        stream.close()
        t.start()
        pumps.append(t)

    def finish(rc):
        for t in pumps:  # children that keep the pipe open must not hang the launcher
            t.join(timeout=5)
        return rc

    while True:
        rc = proc.poll()
        if rc is not None:
            return finish(rc)
        if job.started is not None and expired(job.started, clock(), max_wall):
            break
        sleep(poll)
    print(f"jit-watchdog: max wall time {int(max_wall)}s exceeded, killing the job", file=sys.stderr, flush=True)
    if on_timeout:
        try:
            subprocess.run(shlex.split(on_timeout), timeout=30, check=False,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError):
            pass
    _signal_group(proc, signal.SIGTERM)
    end = clock() + grace
    while proc.poll() is None and clock() < end:
        sleep(0.2)
    if proc.poll() is None:
        _signal_group(proc, signal.SIGKILL)
        proc.wait()
    return finish(EXIT_TIMEOUT)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Kill a JIT job that runs longer than a max wall time after it starts.")
    ap.add_argument("--max-wall", default=None)
    ap.add_argument("--control-file", default=None)
    ap.add_argument("--on-timeout", default=None)
    ap.add_argument("--grace", type=float, default=10.0)
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args(argv)
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    if not cmd:
        ap.error("no command")
    ctl = read_control(a.control_file) if a.control_file else None
    return run(cmd, resolve_max_wall(a.max_wall, os.environ.get("JIT_MAX_WALL_S"), ctl), a.on_timeout, a.grace)


if __name__ == "__main__":
    sys.exit(main())
