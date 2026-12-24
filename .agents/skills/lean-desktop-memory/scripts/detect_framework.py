#!/usr/bin/env python3
"""Guess the desktop framework(s) a project uses, with the file that shows it. Prints JSON."""
import json, os, re, sys

SKIP = {"node_modules", ".git", "dist", "build", "target", "bin", "obj", "venv", ".venv", "__pycache__", "out"}
RULES = [  # (framework, file name regex, content regex)
    ("Electron", r"^package\.json$", r'"electron"\s*:'),
    ("Tauri", r"^(package\.json|Cargo\.toml|tauri\.conf\.json)$", r'@tauri-apps|^tauri\s*=|"tauri"'),
    ("Flutter", r"^pubspec\.yaml$", r"sdk\s*:\s*flutter"),
    ("WPF", r"\.csproj$", r"<UseWPF>\s*true"),
    ("WinForms", r"\.csproj$", r"<UseWindowsForms>\s*true"),
    ("WinUI", r"\.csproj$", r"Microsoft\.WindowsAppSDK|<UseWinUI>\s*true"),
    ("MAUI", r"\.csproj$", r"<UseMaui>\s*true"),
    ("Avalonia", r"\.csproj$", r'Include="Avalonia'),
    ("Qt", r"^CMakeLists\.txt$|\.pro$|\.py$", r"find_package\(\s*Qt|^QT\s*\+?=|^\s*(from|import)\s+(PyQt|PySide)"),
    ("Tkinter", r"\.py$", r"^\s*(from|import)\s+tkinter"),
    ("JavaFX", r"^(pom\.xml|build\.gradle(\.kts)?)$", r"javafx"),
    ("Compose Desktop", r"^build\.gradle(\.kts)?$", r"org\.jetbrains\.compose|compose\.desktop"),
    ("GTK", r"^(CMakeLists\.txt|meson\.build|Cargo\.toml)$|\.py$", r"gtk\+?-?[34]|^gtk4?\s*=|gi\.require_version\(\s*['\"]Gtk"),
]


def detect(root):
    found = {}
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in SKIP)
        for fn in sorted(files):
            rules = [r for r in RULES if re.search(r[1], fn)]
            path = os.path.join(d, fn)
            try:
                if not rules or os.path.getsize(path) > 1_000_000:
                    continue
                with open(path, encoding="utf-8", errors="ignore") as f:
                    text = f.read()
            except OSError:
                continue
            for name, _, pattern in rules:
                if name not in found and re.search(pattern, text, re.M | re.I):
                    found[name] = os.path.relpath(path, root)
    return found


if __name__ == "__main__":
    if len(sys.argv) != 2 or not os.path.isdir(sys.argv[1]):
        sys.exit("usage: detect_framework.py <project_dir>")
    print(json.dumps(detect(sys.argv[1]), indent=2))
