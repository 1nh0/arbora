#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p artifacts/screenshots
printf '\n== Arbora Android Manager and session tests ==\n'
node --test apps/android/tests/*.test.cjs
printf '\n== Arbora Android pop-up and Dashboard smoke (real extension, headless Chromium) ==\n'
python apps/android/tests/manager_browser_smoke.py
printf '\n== Android package isolation and integrity ==\n'
python apps/android/tests/package_android_test.py
python tools/package_android.py --check
printf '\nArbora Android checks passed.\n'
