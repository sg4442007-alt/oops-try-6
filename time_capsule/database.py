"""
SQLite database registry and audit log for the Digital Time Capsule app.

Uses only the Python standard library (sqlite3). Stores capsule metadata and
lifecycle events (SEALED, OPEN_REFUSED, OPENED) without storing private letters
or item contents, preserving capsule encapsulation until the open date.

Note on security:
    Neither the SQLite index nor the JSON capsule files encrypt data.
"""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Iterator


DEFAULT_DB_PATH = Path(__file__).resolve().parent / "time_capsule.db"


@dataclass(frozen=True)
class CapsuleRecord:
    """Read-only database record describing a sealed TimeCapsule."""

    id: int
    name: str
    owner: str
    recipient: str
    open_date: date
    folder_path: Path
    item_count: int
    sealed_at: str

    @property
    def is_locked(self) -> bool:
        return date.today() < self.open_date

    @property
    def days_until_open(self) -> int:
        return max(0, (self.open_date - date.today()).days)


@dataclass(frozen=True)
class CapsuleEvent:
    """Audit event recorded for a registered capsule."""

    id: int
    capsule_id: int
    event_type: str
    event_at: str
    details: str


class CapsuleDatabase:
    """Manages SQLite persistence for sealed TimeCapsule metadata and events."""

    def __init__(self, db_path: str | Path = DEFAULT_DB_PATH) -> None:
        self._db_path = Path(db_path).expanduser().resolve()
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self.initialize()

    @property
    def db_path(self) -> Path:
        return self._db_path

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self._db_path)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON;")
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def initialize(self) -> None:
        """Create database tables and indexes if they do not exist."""
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS capsules (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    owner TEXT NOT NULL,
                    recipient TEXT NOT NULL,
                    open_date TEXT NOT NULL,
                    folder_path TEXT NOT NULL UNIQUE,
                    item_count INTEGER NOT NULL DEFAULT 0,
                    sealed_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_capsules_open_date
                    ON capsules (open_date);

                CREATE TABLE IF NOT EXISTS capsule_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    capsule_id INTEGER NOT NULL,
                    event_type TEXT NOT NULL,
                    event_at TEXT NOT NULL,
                    details TEXT NOT NULL DEFAULT '',
                    FOREIGN KEY (capsule_id)
                        REFERENCES capsules (id)
                        ON DELETE CASCADE
                );
                """
            )

    @staticmethod
    def _row_to_record(row: sqlite3.Row) -> CapsuleRecord:
        return CapsuleRecord(
            id=int(row["id"]),
            name=str(row["name"]),
            owner=str(row["owner"]),
            recipient=str(row["recipient"]),
            open_date=date.fromisoformat(str(row["open_date"])),
            folder_path=Path(str(row["folder_path"])),
            item_count=int(row["item_count"]),
            sealed_at=str(row["sealed_at"]),
        )

    def register_capsule(
        self,
        *,
        name: str,
        owner: str,
        recipient: str,
        open_date: date,
        folder_path: str | Path,
        item_count: int,
    ) -> CapsuleRecord:
        """Insert or update a sealed capsule record and log a SEALED event."""
        resolved_folder = str(Path(folder_path).expanduser().resolve())
        now_ts = datetime.now().isoformat(timespec="seconds")

        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO capsules (
                    name, owner, recipient, open_date, folder_path, item_count, sealed_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(folder_path) DO UPDATE SET
                    name = excluded.name,
                    owner = excluded.owner,
                    recipient = excluded.recipient,
                    open_date = excluded.open_date,
                    item_count = excluded.item_count,
                    sealed_at = excluded.sealed_at
                """,
                (
                    name,
                    owner,
                    recipient,
                    open_date.isoformat(),
                    resolved_folder,
                    item_count,
                    now_ts,
                ),
            )
            row = conn.execute(
                "SELECT * FROM capsules WHERE folder_path = ?",
                (resolved_folder,),
            ).fetchone()
            assert row is not None
            capsule_id = int(row["id"])
            conn.execute(
                """
                INSERT INTO capsule_events (capsule_id, event_type, event_at, details)
                VALUES (?, 'SEALED', ?, ?)
                """,
                (capsule_id, now_ts, f"Sealed with {item_count} item(s)."),
            )
            return self._row_to_record(row)

    def list_capsules(self) -> list[CapsuleRecord]:
        """Return all registered capsules ordered by open date."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM capsules ORDER BY open_date ASC, id ASC"
            ).fetchall()
            return [self._row_to_record(row) for row in rows]

    def get_by_folder(self, folder_path: str | Path) -> CapsuleRecord | None:
        """Look up a capsule record by its folder path."""
        resolved_folder = str(Path(folder_path).expanduser().resolve())
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM capsules WHERE folder_path = ?",
                (resolved_folder,),
            ).fetchone()
            return self._row_to_record(row) if row is not None else None

    def log_event(
        self,
        folder_path: str | Path,
        event_type: str,
        details: str = "",
    ) -> None:
        """Record an access or lifecycle event if the capsule is registered."""
        resolved_folder = str(Path(folder_path).expanduser().resolve())
        now_ts = datetime.now().isoformat(timespec="seconds")
        with self._connect() as conn:
            row = conn.execute(
                "SELECT id FROM capsules WHERE folder_path = ?",
                (resolved_folder,),
            ).fetchone()
            if row is None:
                return
            conn.execute(
                """
                INSERT INTO capsule_events (capsule_id, event_type, event_at, details)
                VALUES (?, ?, ?, ?)
                """,
                (int(row["id"]), event_type, now_ts, details),
            )

    def get_events(self, capsule_id: int) -> list[CapsuleEvent]:
        """Return all logged events for a given capsule ID."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, capsule_id, event_type, event_at, details
                FROM capsule_events
                WHERE capsule_id = ?
                ORDER BY id ASC
                """,
                (capsule_id,),
            ).fetchall()
            return [
                CapsuleEvent(
                    id=int(row["id"]),
                    capsule_id=int(row["capsule_id"]),
                    event_type=str(row["event_type"]),
                    event_at=str(row["event_at"]),
                    details=str(row["details"]),
                )
                for row in rows
            ]

    def delete_capsule(self, capsule_id: int) -> bool:
        """Delete a capsule entry from the index (cascades events)."""
        with self._connect() as conn:
            cursor = conn.execute(
                "DELETE FROM capsules WHERE id = ?",
                (capsule_id,),
            )
            return cursor.rowcount > 0
