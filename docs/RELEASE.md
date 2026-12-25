# Ragshell Release & Packaging Guide

This document defines the release pipeline skeleton required before shipping public desktop installers (`AUD-02`).

## Status
- **License (`AUD-01`):** Apache License 2.0 ([`LICENSE`](../LICENSE)).
- **Packaging config:** Skeleton present at [`apps/desktop/electron-builder.yml`](../apps/desktop/electron-builder.yml). No `electron-builder` dependency or signing keys are committed yet.

## Prerequisites Before First Public Release
1. **License Selection:** Done — root [`LICENSE`](../LICENSE) (`Apache-2.0`) committed and declared in `pyproject.toml`, `sdk-python/pyproject.toml`, and `apps/desktop/package.json`.
2. **Bundled Python Engine Strategy:** Choose one:
   - PyInstaller / Nuitka standalone binary placed under `extraResources/engine`, or
   - Embedded Python distribution with locked wheel cache.
   - Update `apps/desktop/src/main/main.ts` to prefer the bundled engine binary when `app.isPackaged` is `true`.
3. **Code Signing:**
   - **Windows:** EV/OV Authenticode certificate (or Azure Trusted Signing) via `CSC_LINK` / `CSC_KEY_PASSWORD` in CI secrets.
   - **macOS:** Apple Developer ID Application certificate + notarization (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`).
   - **Linux:** Publish SHA-256 checksums and optional GPG signature alongside `.AppImage` / `.deb`.
4. **Auto-Update Safety:**
   - Replace the placeholder `publish.url` in `electron-builder.yml`.
   - Enforce HTTPS-only update feeds and signature verification (`electron-updater`).
   - Never silently downgrade major schema versions without creating a SQLite backup first.
5. **Uninstall Behavior:**
   - NSIS keeps user data (`deleteAppDataOnUninstall: false`) by default so users do not accidentally lose workflows or local LanceDB indices. Document the manual user-data removal paths (`%APPDATA%\Ragshell`, `~/Library/Application Support/Ragshell`, `~/.config/Ragshell`).
6. **Pre-Release Verification Checklist:**
   - Live `npm audit --audit-level=high` and `uv run pip-audit` (resolve or document `orjson` advisories).
   - Cold-start + run + cancel + uninstall smoke test on Windows, macOS, and Linux.
