#!/usr/bin/env python3
"""Local Pi 1.5.2 patch: accept a display name after --resume or -r.

Pi selects its startup session before it loads extensions. Patch both the
bundled CLI and the unbundled modules, which have different source layouts.
The anchors also match an installation with the session-picker-clear patch.
"""

import argparse
import os
import shutil
import sys
import tempfile
from pathlib import Path


# Shared by both layouts. Use the same stores and open path as the normal
# picker; unlike --session <id>, the picker resumes a cross-project original.
FIND_BY_NAME = """\
async function findResumePath(name, cwd, sessionDir) {
    const key = name.toLowerCase();
    const matches = (sessions) => sessions.filter((session) => session.name?.toLowerCase() === key);
    const local = matches(await SessionManager.list(cwd, sessionDir));
    if (local.length > 0) return local.length === 1 ? local[0].path : undefined;
    const all = matches(await SessionManager.listAll(sessionDir));
    return all.length === 1 ? all[0].path : undefined;
}
"""

# Seed the existing single-line input with its cursor at the end so the user
# can edit or clear the query. A CLI argument can contain terminal controls.
SET_QUERY = r"""    setSearchQuery(query) {
        this.searchInput.handlePaste(query.replace(/[\x00-\x1f\x7f-\x9f]/g, " "));
        this.filterSessions(this.searchInput.getValue());
    }
"""

HELP = "  --resume, -r                   Pick a session to resume"
NAMED_HELP = "  --resume, -r [name]            Resume by display name or open the session picker"

BUNDLE = "bundle/chunks/chunk-VEJDBY3O.js"
PICKER = "async function selectSession(currentSessionsLoader,allSessionsLoader,settingsManager)"
MAIN_PICKER = "if(parsed.resume)try{let selectedPath=await selectSession("
BUNDLE_LIST = "(onProgress,signal)=>SessionManager.listAll(sessionDir,onProgress,signal),settingsManager)"
UNBUNDLED_PICKER = "export async function selectSession(currentSessionsLoader, allSessionsLoader, settingsManager)"
UNBUNDLED_LIST = "(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal), settingsManager);"
FOCUS_PICKER = "ui.setFocus(selector.getSessionList())"

PATCHES = {
    "cli/args.js": [
        (
            '        else if (arg === "--resume" || arg === "-r") {\n            result.resume = true;\n        }',
            '        else if (arg === "--resume" || arg === "-r") {\n'
            '            result.resume = true;\n'
            '            const next = args[i + 1];\n'
            '            if (next !== undefined && !next.startsWith("-") && !next.startsWith("@")) {\n'
            '                result.resumeName = normalizeSessionName(args[++i]);\n'
            '            }\n'
            '        }',
        ),
        (HELP, NAMED_HELP),
    ],
    "main.js": [
        ("function findLocalSessionByExactId(", FIND_BY_NAME + "function findLocalSessionByExactId("),
        (
            "    if (parsed.resume) {\n        try {\n",
            "    if (parsed.resume) {\n        try {\n"
            "            if (parsed.resumeName !== undefined) {\n"
            "                const path = await findResumePath(parsed.resumeName, cwd, sessionDir);\n"
            "                if (path) return openSessionOrExit(path, sessionDir);\n"
            "            }\n",
        ),
        (UNBUNDLED_LIST, UNBUNDLED_LIST.replace(", settingsManager);", ", settingsManager, parsed.resumeName);")),
    ],
    "cli/session-picker.js": [
        (UNBUNDLED_PICKER, UNBUNDLED_PICKER[:-1] + ", initialQuery)"),
        (
            "        " + FOCUS_PICKER + ";",
            "        if (initialQuery !== undefined) selector.getSessionList().setSearchQuery(initialQuery);\n        "
            + FOCUS_PICKER + ";",
        ),
    ],
    "modes/interactive/components/session-selector.js": [
        ("    setSortMode(sortMode) {\n        this.sortMode = sortMode;\n        this.filterSessions(",
         SET_QUERY + "    setSortMode(sortMode) {\n        this.sortMode = sortMode;\n        this.filterSessions("),
    ],
    BUNDLE: [
        (
            'else if(arg==="--resume"||arg==="-r")result.resume=!0;',
            'else if(arg==="--resume"||arg==="-r"){result.resume=!0;let next=args[i+1];'
            'if(next!==void 0&&!next.startsWith("-")&&!next.startsWith("@"))result.resumeName=normalizeSessionName(args[++i])}',
        ),
        (HELP, NAMED_HELP),
        ("function findLocalSessionByExactId(", FIND_BY_NAME + "function findLocalSessionByExactId("),
        (
            MAIN_PICKER,
            "if(parsed.resume)try{if(parsed.resumeName!==void 0){let path=await findResumePath(parsed.resumeName,cwd,sessionDir);"
            "if(path)return openSessionOrExit(path,sessionDir)}let selectedPath=await selectSession(",
        ),
        (BUNDLE_LIST, BUNDLE_LIST[:-1] + ",parsed.resumeName)"),
        (PICKER, PICKER[:-1] + ",initialQuery)"),
        (FOCUS_PICKER, "initialQuery!==void 0&&selector.getSessionList().setSearchQuery(initialQuery)," + FOCUS_PICKER),
        (
            "}setSortMode(sortMode){this.sortMode=sortMode,this.filterSessions(this.searchInput.getValue())}",
            "}\n" + SET_QUERY + "setSortMode(sortMode){this.sortMode=sortMode,this.filterSessions(this.searchInput.getValue())}",
        ),
    ],
}


def patch_target(text, edits):
    """Accept only one complete set of original or replacement anchors."""
    if all(text.count(new) == 1 for _, new in edits):
        remainder = text
        for _, new in edits:
            remainder = remainder.replace(new, "", 1)
        if all(old not in remainder for old, _ in edits):
            return text, "APPLIED"
    if all(text.count(old) == 1 and new not in text for old, new in edits):
        for old, new in edits:
            text = text.replace(old, new, 1)
        return text, "NOT APPLIED"
    return text, "NOT FOUND"


def apply(root, backup, updates):
    """Back up all originals and stage every replacement before the first write."""
    backup.mkdir(parents=True, exist_ok=False)
    print(f"Backup directory: {backup}", flush=True)
    for rel in updates:
        dest = backup / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / rel, dest)

    staged = []
    try:
        for rel, text in updates.items():
            target = root / rel
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent,
                                             prefix=".pi-resume-", delete=False) as out:
                stage = Path(out.name)
                staged.append((stage, target))
                out.write(text)
            shutil.copymode(target, stage)
        for stage, target in staged:
            os.replace(stage, target)
            print(f"{target.relative_to(root)}: APPLIED")
    finally:
        for stage, _ in staged:
            stage.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True, help="the Pi 1.5.2 dist directory")
    parser.add_argument("--check", action="store_true", help="report patch states without writing")
    parser.add_argument("--backup-dir", type=Path, help="a new directory for the original files")
    args = parser.parse_args()
    if not args.check and args.backup_dir is None:
        parser.error("--backup-dir is required when applying the patch")
    root = args.root.expanduser().resolve()
    updates = {}
    unsupported = False
    for rel, edits in PATCHES.items():
        try:
            text = (root / rel).read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            print(f"{rel}: NOT FOUND ({error})", file=sys.stderr)
            unsupported = True
            continue
        updated, state = patch_target(text, edits)
        print(f"{rel}: {state}")
        if state == "NOT FOUND":
            unsupported = True
        elif state == "NOT APPLIED":
            updates[rel] = updated
    if unsupported:
        print("Pi's layout changed or a file is partially patched. No files written.", file=sys.stderr)
        return 1
    if args.check or not updates:
        return 0
    try:
        apply(root, args.backup_dir.expanduser().resolve(), updates)
    except OSError as error:
        print(f"Patch failed: {error}. If files were replaced, restore originals from the backup "
              "directory printed above, or retry with a new backup directory.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
