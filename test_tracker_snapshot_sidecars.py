"""All databases and journals are local to each test's temporary directory."""
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest

from tracker_backup import backup_database


class SnapshotSidecars(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "source.db"
        self.backups = self.db.parent / "backups"
        self.backups.mkdir()
        with closing(sqlite3.connect(self.db)) as conn:
            conn.execute("CREATE TABLE usage_log(id INTEGER PRIMARY KEY)")

    def test_no_publish_over_orphaned_sqlite_journals(self):
        for day, suffix in enumerate(("-wal", "-shm", "-journal"), 1):
            with self.subTest(suffix=suffix):
                stamp = f"2026120{day}"
                dst = self.backups / f"chrono-{stamp}.db"
                sidecar = Path(str(dst) + suffix)
                sidecar.write_bytes(b"preserve")
                with self.assertRaises(OSError):
                    backup_database(self.db, self.backups, stamp=stamp)
                self.assertEqual(sidecar.read_bytes(), b"preserve")
                self.assertFalse(dst.exists())
                sidecar.unlink()
                self.assertEqual(backup_database(self.db, self.backups, stamp=stamp), str(dst))

    def test_rotation_keeps_database_with_journal_and_normal_backup(self):
        old = Path(backup_database(self.db, self.backups, stamp="20261201"))
        busy = Path(backup_database(self.db, self.backups, stamp="20261202"))
        sidecar = Path(str(busy) + "-journal")
        sidecar.write_bytes(b"preserve")
        backup_database(self.db, self.backups, keep=2, stamp="20261203")
        self.assertTrue(old.is_file())
        backup_database(self.db, self.backups, keep=1, stamp="20261204")
        self.assertTrue(busy.is_file())
        self.assertEqual(sidecar.read_bytes(), b"preserve")
        self.assertFalse(old.exists())

