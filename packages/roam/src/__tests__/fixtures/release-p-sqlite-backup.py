#!/usr/bin/env python3
# Test fixture only. It creates every source itself in a new empty directory.
from contextlib import ExitStack, closing
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tarfile


STORES = (
    ("catalog", "global/spider.db", "spider.sqlite"),
    ("usage", "global/usage.db", "usage.sqlite"),
    ("journal", "global/roam/journal.db", "roam-journal.sqlite"),
    ("worktree", "global/roam/stores/worktree.db", "linked-worktree.sqlite"),
)
MACHINE = "00000000-0000-4000-8000-000000000002"


def fixture(root, control):
    with ExitStack() as stack:
        for key, path, _ in STORES:
            file = root / path
            file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            writer = stack.enter_context(closing(sqlite3.connect(file, isolation_level=None)))
            writer.executescript("""
                PRAGMA journal_mode=WAL;
                PRAGMA wal_autocheckpoint=0;
                PRAGMA synchronous=OFF;
                CREATE TABLE binding(machine, store, stream);
                CREATE TABLE facts(value);
            """)
            writer.execute("INSERT INTO binding VALUES(?,?,?)", (MACHINE, key, "stream-" + key))
            writer.execute("INSERT INTO facts VALUES(?)", ("committed-in-wal:" + key,))

        # O's recursive global backup excluded stores/staging, not live SQLite
        # files and their sidecars. Model that result on these fixtures only.
        backups = root / "backups"
        backups.mkdir(mode=0o700)
        with tarfile.open(backups / "old.tar", "w") as archive:
            archive.add(root / "global", arcname="global", filter=lambda entry: None
                        if entry.name.startswith("global/roam/stores") else entry)


def main():
    root = Path.cwd()
    info = root.lstat()
    if (len(sys.argv) != 2 or sys.argv[1] not in {"online", "wrong-store", "unsafe-source", "unsafe-tar"}
            or not root.name.startswith("backup-fixture-") or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700 or any(root.iterdir())):
        raise SystemExit("fixture needs a new empty private directory")
    os.umask(0o077)
    fixture(root, sys.argv[1])


if __name__ == "__main__":
    main()
