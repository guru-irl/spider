#!/usr/bin/env python3
# Test fixture only. It creates every source itself in a new empty directory.
from contextlib import ExitStack, closing
import hashlib
import io
import json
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
    ("repo", "global/roam/stores/repo.db", "linked-repo.sqlite"),
    ("intercom", "global/roam/intercom/queue.db", "intercom.sqlite"),
)
MACHINE = "00000000-0000-4000-8000-000000000002"
OPERATION = "fixture-install"
METADATA = {
    "global/roam/active-release.json": b'"/fixture/release"\n',
    "global/roam/move-policy.sha256": b"a" * 64 + b"\n",
}


class Hold(Exception):
    pass


def private_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600 or path.resolve(strict=True) != path):
        raise Hold("backup-source-unproved")
    return info


def source_pin(file):
    try:
        if os.path.lexists(str(file) + "-journal"):
            raise Hold("backup-source-unproved")
        return tuple((info.st_dev, info.st_ino) for info in (
            private_file(file), private_file(Path(str(file) + "-wal")), private_file(Path(str(file) + "-shm"))))
    except OSError as error:
        raise Hold("backup-source-unproved") from error


def open_readonly(file):
    return closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=0, isolation_level=None))


def check_binding(db, key):
    if db.execute("SELECT machine, store, stream FROM binding").fetchall() != [(MACHINE, key, "stream-" + key)]:
        raise Hold("backup-store-unproved")


def artifact(path):
    info = private_file(path)
    digest = hashlib.sha256()
    with path.open("rb") as saved:
        for chunk in iter(lambda: saved.read(65536), b""):
            digest.update(chunk)
    return dict(file=path.name, mode=0o600, bytes=info.st_size, sha256=digest.hexdigest())


def create_private(path):
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb")


def copy_store(root, staging, store, pin):
    key, source_name, name = store
    source, output = root / source_name, staging / name
    if source_pin(source) != pin:
        raise Hold("backup-source-unproved")

    def progress(status, _remaining, _total):
        # SQLite OK or DONE. Don't retry an unexpected busy/locked step.
        if status not in (0, 101):
            raise Hold("backup-sqlite-unproved")

    with open_readonly(source) as reader:
        reader.execute("BEGIN")
        check_binding(reader, key)
        with create_private(output):
            pass
        with closing(sqlite3.connect(output, timeout=0, isolation_level=None)) as destination:
            reader.backup(destination, pages=16, progress=progress, sleep=0)
        if source_pin(source) != pin:
            raise Hold("backup-source-unproved")

    # The backup copies the WAL bit in the database header. Reopen the new
    # file to avoid using the destination connection's cached journal mode.
    with closing(sqlite3.connect(output, timeout=0, isolation_level=None)) as destination:
        if destination.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
            raise Hold("backup-sqlite-unproved")
    wal, shm, journal = (Path(str(output) + suffix) for suffix in ("-wal", "-shm", "-journal"))
    if any(os.path.lexists(path) for path in (wal, journal)):
        raise Hold("backup-sqlite-unproved")
    # Some SQLite builds leave SHM on the disposable destination. It has
    # no other open handles and no WAL. Never remove a source sidecar.
    if os.path.lexists(shm):
        private_file(shm)
        shm.unlink()
    with open_readonly(output) as restored:
        check_binding(restored, key)
        if (restored.execute("PRAGMA journal_mode").fetchone() != ("delete",)
                or restored.execute("PRAGMA quick_check").fetchall() != [("ok",)]):
            raise Hold("backup-sqlite-unproved")
    if any(os.path.lexists(path) for path in (wal, shm, journal)):
        raise Hold("backup-sqlite-unproved")
    dev, ino = pin[0]
    return dict(storeKey=key, streamId="stream-" + key, source=dict(name=source_name, dev=str(dev), ino=str(ino)),
                quickCheck="ok", **artifact(output))


def metadata_archive(path, unsafe):
    contents = dict(METADATA)
    if unsafe:
        contents["global/roam/journal.db-wal"] = b"synthetic forbidden member"
    with create_private(path) as saved, tarfile.open(fileobj=saved, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, content in contents.items():
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode = len(content), 0o600
            archive.addfile(entry, io.BytesIO(content))

    members = []
    with tarfile.open(path, mode="r:") as archive:
        for entry in archive:
            if entry.name.lower().endswith((".db", ".sqlite", ".sqlite3", "-wal", "-shm", "-journal")):
                raise Hold("tar-database-member")
            content = METADATA.get(entry.name)
            if (content is None or entry.name in members or entry.type != tarfile.REGTYPE or entry.mode != 0o600
                    or entry.size != len(content) or archive.extractfile(entry).read() != content):
                raise Hold("tar-member-unproved")
            members.append(entry.name)
    if set(members) != METADATA.keys():
        raise Hold("tar-member-unproved")
    return dict(members=members, **artifact(path))


def fixture(root, control):
    with ExitStack() as stack:
        writers = []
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
            stream = "other-stream" if key == "journal" and control == "wrong-store" else "stream-" + key
            writer.execute("INSERT INTO binding VALUES(?,?,?)", (MACHINE, key, stream))
            writer.execute("INSERT INTO facts VALUES(?)", ("committed-in-wal:" + key,))
            writers.append(writer)
        if control == "unsafe-source":
            os.link(root / STORES[0][1], root / "extra-catalog-link")

        # Prove the exact store set and each source before creating a backup path.
        pins = []
        for key, source, _ in STORES:
            file = root / source
            pins.append(source_pin(file))
            with open_readonly(file) as reader:
                check_binding(reader, key)

        backups = root / "backups"
        backups.mkdir(mode=0o700)
        staging = backups / (OPERATION + ".partial")
        staging.mkdir(mode=0o700)
        stores = [copy_store(root, staging, store, pin) for store, pin in zip(STORES, pins)]
        metadata = metadata_archive(staging / "metadata.tar", control == "unsafe-tar")
        for writer in writers:
            writer.execute("INSERT INTO facts VALUES('after-backup')")
        receipt = dict(version=1, kind="sqlite-online-backup", machineId=MACHINE, operationId=OPERATION,
                       stores=stores, metadata=metadata)
        with create_private(staging / "receipt.json") as saved:
            saved.write(json.dumps(receipt).encode("utf-8") + b"\n")
        # A failed fixture leaves no complete address. A retry gets a new fixture root.
        staging.rename(backups / OPERATION)


def main():
    root = Path.cwd()
    info = root.lstat()
    if (len(sys.argv) != 2 or sys.argv[1] not in {"online", "wrong-store", "unsafe-source", "unsafe-tar"}
            or not root.name.startswith("backup-fixture-") or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700 or any(root.iterdir())):
        raise SystemExit("fixture needs a new empty private directory")
    os.umask(0o077)
    try:
        fixture(root, sys.argv[1])
    except Hold as error:
        sys.exit("HOLD (fixture only): " + str(error))
    except (OSError, sqlite3.Error, tarfile.TarError):
        sys.exit("HOLD (fixture only): backup-unproved")


if __name__ == "__main__":
    main()
