#!/usr/bin/env python3
"""GPU memory used by a process tree. NVIDIA only (needs nvidia-smi). Prints JSON.

"mib": null means unavailable, which is not the same as zero. Windows (WDDM) often
reports N/A per process; use Task Manager or Windows Performance Analyzer there.
"""
import argparse, json, subprocess, sys
import xml.etree.ElementTree as ET
from measure_memory import linux_children, psutil


def parse(xml_text, pids):
    total, unknown = {}, False
    for gpu in ET.fromstring(xml_text).findall("gpu"):
        for info in gpu.findall("processes/process_info"):
            if int(info.findtext("pid", "-1")) not in pids:
                continue
            value = info.findtext("used_memory", "").split()
            if value and value[0].isdigit():
                key = gpu.get("id", "?")
                total[key] = total.get(key, 0) + int(value[0])
            else:
                unknown = True
    return None if unknown or not total else sum(total.values())


def tree(pid):
    if sys.platform.startswith("linux"):
        return set(linux_children(pid))
    if psutil is None:
        return {pid}
    root = psutil.Process(pid)
    return {pid} | {c.pid for c in root.children(recursive=True)}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pid", type=int, required=True)
    pid = ap.parse_args().pid
    if pid <= 0:
        ap.error("PID must be positive")
    try:
        out = subprocess.run(["nvidia-smi", "-q", "-x"], capture_output=True, text=True, check=True, timeout=30).stdout
        mib, note = parse(out, tree(pid)), "NVIDIA per-process memory"
        if mib is None:
            note = "process not listed by nvidia-smi, or memory reported as N/A"
    except Exception as exc:
        mib, note = None, f"unavailable: {exc}"
    print(json.dumps({"pid": pid, "mib": mib, "note": note}))


if __name__ == "__main__":
    main()
