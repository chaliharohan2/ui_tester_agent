"""SQLite storage for UI test chats, messages, and logged test findings."""

from __future__ import annotations

import json
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    page_url TEXT NOT NULL DEFAULT '',
    page_title TEXT NOT NULL DEFAULT '',
    settings TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    parts TEXT NOT NULL DEFAULT '[]',
    llm TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'completed',
    notice TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, seq);
CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    details TEXT NOT NULL DEFAULT '',
    repro TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_chat ON findings(chat_id, created_at);
CREATE TABLE IF NOT EXISTS documents (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    PRIMARY KEY (chat_id, seq)
);
"""


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


class Database:
    def __init__(self, path: Path | str):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            self._conn.execute("PRAGMA foreign_keys = ON")
            self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.executescript(SCHEMA)
            self._conn.execute("UPDATE messages SET status = 'interrupted' WHERE status = 'running'")
            self._conn.commit()

    def _run(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
            self._conn.commit()
            return rows

    # ------------------------------------------------------------------ chats

    def create_chat(
        self,
        title: str,
        settings: dict[str, Any],
        page_url: str = "",
        page_title: str = "",
    ) -> dict[str, Any]:
        chat_id, now = new_id("chat"), time.time()
        self._run(
            "INSERT INTO chats (id, title, page_url, page_title, settings, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (chat_id, title, page_url, page_title, json.dumps(settings), now, now),
        )
        return self.get_chat(chat_id)  # type: ignore[return-value]

    def get_chat(self, chat_id: str) -> dict[str, Any] | None:
        rows = self._run("SELECT * FROM chats WHERE id = ?", (chat_id,))
        if not rows:
            return None
        row = dict(rows[0])
        row["settings"] = json.loads(row["settings"])
        return row

    def list_chats(self) -> list[dict[str, Any]]:
        rows = self._run(
            "SELECT id, title, page_url, page_title, created_at, updated_at "
            "FROM chats ORDER BY updated_at DESC"
        )
        return [dict(row) for row in rows]

    def update_chat(
        self,
        chat_id: str,
        *,
        title: str | None = None,
        page_url: str | None = None,
        page_title: str | None = None,
        settings: dict[str, Any] | None = None,
    ) -> None:
        sets, params = ["updated_at = ?"], [time.time()]
        if title is not None:
            sets.append("title = ?")
            params.append(title)
        if page_url is not None:
            sets.append("page_url = ?")
            params.append(page_url)
        if page_title is not None:
            sets.append("page_title = ?")
            params.append(page_title)
        if settings is not None:
            sets.append("settings = ?")
            params.append(json.dumps(settings))
        params.append(chat_id)
        self._run(f"UPDATE chats SET {', '.join(sets)} WHERE id = ?", tuple(params))

    def delete_chat(self, chat_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM chats WHERE id = ?", (chat_id,))
            self._conn.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------------ documents

    def set_documents(self, chat_id: str, documents: list[dict[str, str]]) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM documents WHERE chat_id = ?", (chat_id,))
            self._conn.executemany(
                "INSERT INTO documents (chat_id, seq, name, content) VALUES (?, ?, ?, ?)",
                [(chat_id, i, d["name"], d["content"]) for i, d in enumerate(documents)],
            )
            self._conn.commit()

    def documents(self, chat_id: str) -> list[dict[str, str]]:
        rows = self._run("SELECT name, content FROM documents WHERE chat_id = ? ORDER BY seq ASC", (chat_id,))
        return [dict(row) for row in rows]

    # ------------------------------------------------------------------ messages

    def add_message(
        self,
        chat_id: str,
        role: str,
        content: str = "",
        *,
        parts: list[dict[str, Any]] | None = None,
        llm: list[dict[str, Any]] | None = None,
        status: str = "completed",
        notice: str = "",
    ) -> str:
        msg_id, now = new_id("msg"), time.time()
        with self._lock:
            seq_row = self._conn.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE chat_id = ?",
                (chat_id,),
            ).fetchone()
            seq = int(seq_row["next_seq"])
            self._conn.execute(
                "INSERT INTO messages (id, chat_id, seq, role, content, parts, llm, status, notice, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    msg_id,
                    chat_id,
                    seq,
                    role,
                    content,
                    json.dumps(parts or []),
                    json.dumps(llm or []),
                    status,
                    notice,
                    now,
                ),
            )
            self._conn.commit()
        return msg_id

    def finish_message(
        self,
        message_id: str,
        *,
        content: str,
        parts: list[dict[str, Any]],
        llm: list[dict[str, Any]],
        status: str,
        notice: str = "",
    ) -> None:
        self._run(
            "UPDATE messages SET content = ?, parts = ?, llm = ?, status = ?, notice = ? WHERE id = ?",
            (content, json.dumps(parts), json.dumps(llm), status, notice, message_id),
        )

    def messages(self, chat_id: str) -> list[dict[str, Any]]:
        rows = self._run("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq ASC", (chat_id,))
        out: list[dict[str, Any]] = []
        for row in rows:
            d = dict(row)
            d["parts"] = json.loads(d["parts"])
            d["llm"] = json.loads(d["llm"])
            out.append(d)
        return out

    # ------------------------------------------------------------------ findings

    def add_finding(
        self,
        chat_id: str,
        message_id: str,
        *,
        title: str,
        status: str,
        severity: str = "info",
        details: str = "",
        repro: str = "",
        url: str = "",
    ) -> dict[str, Any]:
        finding_id, now = new_id("find"), time.time()
        self._run(
            "INSERT INTO findings (id, chat_id, message_id, title, status, severity, details, repro, url, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (finding_id, chat_id, message_id, title, status, severity, details, repro, url, now),
        )
        return {
            "id": finding_id,
            "chat_id": chat_id,
            "message_id": message_id,
            "title": title,
            "status": status,
            "severity": severity,
            "details": details,
            "repro": repro,
            "url": url,
            "created_at": now,
        }

    def findings(self, chat_id: str) -> list[dict[str, Any]]:
        rows = self._run(
            "SELECT * FROM findings WHERE chat_id = ? ORDER BY created_at ASC",
            (chat_id,),
        )
        return [dict(row) for row in rows]
