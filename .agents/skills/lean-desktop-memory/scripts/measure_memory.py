#!/usr/bin/env python3
"""Sample a desktop app's memory (whole process tree) and flag leak-like growth.

Usage:
  python measure_memory.py --pid 1234 --duration 60 --interval 1 --csv out.csv
  python measure_memory.py --cmd "./myapp --flag" --duration 120
  python measure_memory.py --pid 1234 --name "after-open-editor"   # label for before/after tables

Metric: PSS on Linux (best: shared pages split fairly), USS elsewhere via psutil
(private memory, comparable to Windows "private working set"); falls back to RSS.
Needs psutil on Windows/macOS (pip install psutil); Linux works without it.
Leak heuristic: linear-fit slope over the second half of the run (skips warm-up).
--cmd closes the app when sampling ends (POSIX: its process group; Windows: only the
launched process). Use --pid to leave the app running.
Exit code 0 after a completed run; read the printed verdict. Use identical scenarios for before/after.
"""
import argparse, os, shlex, signal, subprocess, sys, time, statistics

try:
    import psutil
except ImportError:
    psutil = None

def ppid_tree(pid, proc_root="/proc"):
    """Fallback for kernels without /proc/<pid>/task/<tid>/children: build the tree from parent PIDs."""
    kids = {}
    for name in os.listdir(proc_root):
        if name.isdigit():
            try:
                with open(f"{proc_root}/{name}/stat") as f:
                    ppid = int(f.read().rsplit(")", 1)[1].split()[1])
            except (OSError, IndexError, ValueError):
                continue
            kids.setdefault(ppid, []).append(int(name))
    out, stack = [], [pid]
    while stack:
        p = stack.pop()
        out.append(p)
        stack += kids.get(p, [])
    return out

def linux_children(pid):
    if not os.path.exists(f"/proc/{os.getpid()}/task/{os.getpid()}/children"):
        return ppid_tree(pid)
    out, stack = [], [pid]
    while stack:
        p = stack.pop()
        out.append(p)
        try:
            tids = os.listdir(f"/proc/{p}/task")
        except OSError:
            continue
        for tid in tids:  # children are listed under the thread that spawned them
            try:
                with open(f"/proc/{p}/task/{tid}/children") as f:
                    stack += [int(x) for x in f.read().split()]
            except OSError:
                pass
    return out

def sample(pid):
    """Return (bytes, metric, incomplete). Never mix metrics within a sample."""
    if sys.platform.startswith("linux"):
        if not os.path.exists(f"/proc/{pid}"):
            return None
        procs = linux_children(pid)
        values = []
        for p in procs:
            try:
                with open(f"/proc/{p}/smaps_rollup") as f:
                    values.append(next(int(line.split()[1]) * 1024 for line in f if line.startswith("Pss:")))
            except (OSError, StopIteration, ValueError):
                break
        else:
            return sum(values), "PSS", False
        metric = "RSS"
        values = []
        for p in procs:
            try:
                with open(f"/proc/{p}/statm") as f:
                    values.append(int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE"))
            except (OSError, ValueError, IndexError):
                pass
        return sum(values), metric, len(values) != len(procs)
    if psutil is None:
        sys.exit("psutil required on this OS: pip install psutil")
    try:
        root = psutil.Process(pid)
        procs = [root] + root.children(recursive=True)
    except psutil.NoSuchProcess:
        return None
    except psutil.AccessDenied:
        return 0, "unavailable", True
    values = []
    for proc in procs:
        try:
            values.append(proc.memory_full_info().uss)
        except (psutil.Error, AttributeError):
            break
    else:
        return sum(values), "USS", False
    values = []
    for proc in procs:
        try:
            values.append(proc.memory_info().rss)
        except psutil.Error:
            pass
    return sum(values), "RSS", len(values) != len(procs)

def slope(xs, ys):
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den if den else 0.0

def trend(xs, ys, threshold, min_growth=5.0):
    """xs seconds, ys MiB. Looks at the second half; growth floor is absolute, not relative to app size."""
    half = len(ys) // 2
    s = slope(xs[half:], ys[half:]) * 60
    tail = ys[half:]
    q = max(1, len(tail) // 4)
    growth = statistics.median(tail[-q:]) - statistics.median(tail[:q])
    if not (s > threshold and growth >= min_growth):
        return "none"
    n = max(2, len(tail) // 4)
    return "leak" if slope(xs[-n:], ys[-n:]) * 60 > threshold else "plateau"

def is_leak(xs, ys, threshold, min_growth=5.0):
    return trend(xs, ys, threshold, min_growth) == "leak"

def stop_tree(proc):
    """Close an app launched with --cmd, including its children."""
    try:
        if os.name != "nt":
            os.killpg(proc.pid, signal.SIGTERM)
        elif psutil is not None:
            root = psutil.Process(proc.pid)
            procs = root.children(recursive=True) + [root]
            for p in procs:
                try:
                    p.terminate()
                except psutil.Error:
                    pass
            for p in psutil.wait_procs(procs, timeout=5)[1]:
                try:
                    p.kill()
                except psutil.Error:
                    pass
        else:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
    except Exception as exc:  # cleanup must not discard the collected samples
        print(f"warning: could not close the app: {exc}", file=sys.stderr)

def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--pid", type=int)
    g.add_argument("--cmd", help="launch the app, sample it, then close it")
    ap.add_argument("--duration", type=float, default=60)
    ap.add_argument("--interval", type=float, default=1)
    ap.add_argument("--csv")
    ap.add_argument("--name", default="run")
    ap.add_argument("--warmup", type=float, default=0, help="seconds excluded from trend analysis")
    ap.add_argument("--threshold", type=float, default=1.0, help="trend threshold in MiB/min")
    ap.add_argument("--min-growth", type=float, default=5.0, help="MiB of rise needed to flag (filters noise)")
    a = ap.parse_args()
    import math
    if not all(math.isfinite(v) for v in (a.duration, a.interval, a.warmup, a.threshold)) or a.duration <= 0 or a.interval <= 0 or a.warmup < 0 or a.warmup >= a.duration or a.threshold < 0 or not math.isfinite(a.min_growth) or a.min_growth < 0 or (a.pid is not None and a.pid <= 0):
        ap.error("invalid duration, interval, warmup, threshold, min-growth or PID")

    proc = None
    pid = a.pid
    if a.cmd:
        # No shell: the PID must be the app itself, not an sh wrapper that would read ~0 MB.
        try:
            argv = shlex.split(a.cmd, posix=os.name != "nt")
            if os.name == "nt":
                argv = [x.strip('"') for x in argv]  # keep backslashes in Windows paths
            if not argv:
                ap.error("--cmd is empty")
            proc = subprocess.Popen(argv, start_new_session=(os.name != "nt"))
        except (OSError, ValueError) as exc:
            ap.error(f"cannot launch --cmd: {exc}")
        pid = proc.pid
        time.sleep(1)

    t0, ts, mb = time.monotonic(), [], []
    metrics, incomplete = [], []
    try:
        while time.monotonic() - t0 < a.duration:
            m = None if proc and proc.poll() is not None else sample(pid)
            if m is None:
                print("process exited"); break
            ts.append(time.monotonic() - t0); mb.append(m[0] / 1048576)
            metrics.append(m[1]); incomplete.append(m[2])
            time.sleep(a.interval)
    except KeyboardInterrupt:
        pass
    finally:
        if proc:
            stop_tree(proc)

    if len(mb) < 4:
        sys.exit("too few samples")
    if a.csv:
        with open(a.csv, "w") as f:
            f.write("seconds,MB,metric,incomplete\n")
            f.writelines(f"{t:.3f},{m:.3f},{metric},{int(partial)}\n" for t, m, metric, partial in zip(ts, mb, metrics, incomplete))
    if max(mb) <= 0:
        sys.exit("Measured 0 MB: the target probably exited or --pid is a launcher wrapper. Check the PID/command.")
    print("Metrics:", ", ".join(sorted(set(metrics))), "(MB values are MiB)")
    if len(set(metrics)) != 1 or any(incomplete):
        print("VERDICT: inconclusive - mixed metrics or incomplete process tree; repeat measurement.")
        return
    steady = [(t, m) for t, m in zip(ts, mb) if t >= a.warmup]
    if len(steady) < 4:
        print("VERDICT: inconclusive - insufficient post-warmup samples.")
        return
    half = len(steady) // 2
    xs, ys = zip(*steady)
    s = slope(xs[half:], ys[half:]) * 60
    print(f"Post-warmup p95={sorted(ys)[max(0, math.ceil(len(ys)*0.95)-1)]:.1f} MiB")  # MB per minute
    print(f"[{a.name}] samples={len(mb)} start={mb[0]:.1f}MB median={statistics.median(mb):.1f}MB "
          f"peak={max(mb):.1f}MB end={mb[-1]:.1f}MB")
    print(f"[{a.name}] steady-state trend: {s:+.2f} MB/min (second half of run)")
    verdict = trend(xs, ys, a.threshold, a.min_growth)
    if verdict == "plateau":
        print("VERDICT: inconclusive - memory grew, then flattened. Run longer to tell warm-up from a stepped leak.")
    elif verdict == "leak":
        print("VERDICT: potential leak - memory keeps climbing. Repeat the action in a loop and take heap snapshots.")
    else:
        print("VERDICT: no leak-like growth detected by this heuristic. Confirm with a longer repeated-action run.")

if __name__ == "__main__":
    main()
