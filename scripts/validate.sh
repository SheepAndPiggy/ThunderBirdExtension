#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
import json
from pathlib import Path

root = Path.cwd()
manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))

required_permissions = {
    "accountsRead",
    "accountsFolders",
    "messagesRead",
    "messagesMove",
    "messagesUpdate",
    "messagesTags",
    "messagesImport",
    "storage",
    "alarms",
    "menus",
    "notifications",
}
missing_permissions = required_permissions - set(manifest.get("permissions", []))
if missing_permissions:
    raise SystemExit(f"Missing permissions: {sorted(missing_permissions)}")

required_files = [
    "background/background.html",
    "background/background.js",
    "options/options.html",
    "options/options.js",
    "mainPopup/popup.html",
    "messagePopup/popup.html",
    "services/ai.js",
    "services/classifier.js",
    "services/digest.js",
    "services/interestRanker.js",
    "services/organizer.js",
    "shared/storage.js",
    "README.md",
]
missing_files = [path for path in required_files if not (root / path).is_file()]
if missing_files:
    raise SystemExit(f"Missing files: {missing_files}")

assert manifest["background"]["page"] == "background/background.html"
assert manifest["options_ui"]["page"] == "options/options.html"
assert manifest["browser_specific_settings"]["gecko"]["strict_min_version"] >= "128.0"

print("validation-ok")
PY
