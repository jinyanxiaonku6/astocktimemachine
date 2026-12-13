#!/usr/bin/env python3
"""Incrementally upsert events.json into local online.sqlite and/or Turso.

Never deletes existing rows. Matches on (event_date, category, title).
Updates meta.event_count afterwards.

  python scripts/upload_events_turso.py --local data/online.sqlite
  python scripts/upload_events_turso.py --turso
  python scripts/upload_events_turso.py --local data/online-sample.sqlite --turso
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EVENTS = ROOT / "data" / "events.json"
WRITE_TOKEN = Path("/home/box/.secrets/hangqing-turso-db-token-write")
DB_URL = "libsql://hangqing-time-machine-jinyanxiaonku6.aws-ap-southeast-1.turso.io"


def resolve_turso_creds() -> tuple[str, str]:
    env_url = os.environ.get("TURSO_DATABASE_URL", "").strip()
    env_tok = os.environ.get("TURSO_AUTH_TOKEN", "").strip()
    if env_url and env_tok:
        return env_url, env_tok
    dot_env = ROOT / ".env.turso"
    if dot_env.exists():
        kv: dict[str, str] = {}
        for line in dot_env.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip().strip('"').strip("'")
        if kv.get("TURSO_DATABASE_URL") and kv.get("TURSO_AUTH_TOKEN"):
            return kv["TURSO_DATABASE_URL"], kv["TURSO_AUTH_TOKEN"]
    if WRITE_TOKEN.exists():
        return DB_URL, WRITE_TOKEN.read_text(encoding="utf-8").strip()
    raise SystemExit("missing Turso write creds (set TURSO_DATABASE_URL/TURSO_AUTH_TOKEN or .env.turso)")


def load_events() -> list[dict]:
    events = json.loads(EVENTS.read_text(encoding="utf-8"))
    today = date.today().isoformat()
    out = []
    for event in events:
        if event["category"] not in {"policy", "industry", "company", "market"}:
            raise SystemExit(f"bad category: {event}")
        if not event.get("eventDate") or not event.get("title") or not event.get("sourceName"):
            raise SystemExit(f"missing fields: {event}")
        if event["eventDate"] > today:
            raise SystemExit(f"future event: {event['eventDate']} {event['title']}")
        symbols = ",".join(
            part.strip()
            for part in str(event.get("symbols") or "").replace("，", ",").split(",")
            if part.strip()
        )
        out.append(
            {
                "event_date": event["eventDate"],
                "category": event["category"],
                "title": event["title"],
                "summary": event["summary"],
                "symbols": symbols,
                "source_name": event["sourceName"],
                "source_url": event.get("sourceUrl") or None,
                "source_note": event.get("sourceNote") or None,
            }
        )
    return out


def ensure_indexes(conn: sqlite3.Connection) -> None:
    conn.execute("CREATE INDEX IF NOT EXISTS idx_event_date ON event(event_date)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_event_cat_date ON event(category, event_date)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_event_title_date ON event(event_date, category, title)"
    )


def upsert_sqlite(path: Path, events: list[dict]) -> tuple[int, int, int]:
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA busy_timeout=60000")
    ensure_indexes(conn)
    existing = {
        (r[0], r[1], r[2])
        for r in conn.execute("SELECT event_date, category, title FROM event").fetchall()
    }
    inserted = updated = 0
    for event in events:
        key = (event["event_date"], event["category"], event["title"])
        if key in existing:
            conn.execute(
                """
                UPDATE event
                SET summary=?, symbols=?, source_name=?, source_url=?, source_note=?
                WHERE event_date=? AND category=? AND title=?
                """,
                (
                    event["summary"],
                    event["symbols"],
                    event["source_name"],
                    event["source_url"],
                    event["source_note"],
                    event["event_date"],
                    event["category"],
                    event["title"],
                ),
            )
            updated += 1
        else:
            conn.execute(
                """
                INSERT INTO event
                  (event_date, category, title, summary, symbols, source_name, source_url, source_note)
                VALUES (?,?,?,?,?,?,?,?)
                """,
                (
                    event["event_date"],
                    event["category"],
                    event["title"],
                    event["summary"],
                    event["symbols"],
                    event["source_name"],
                    event["source_url"],
                    event["source_note"],
                ),
            )
            inserted += 1
            existing.add(key)
    count = conn.execute("SELECT COUNT(*) FROM event").fetchone()[0]
    conn.execute(
        "INSERT INTO meta(key,value) VALUES('event_count', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (str(count),),
    )
    conn.commit()
    conn.close()
    return inserted, updated, count


def upsert_turso(events: list[dict]) -> tuple[int, int, int]:
    try:
        from libsql_client import create_client_sync
    except ImportError:
        # fallback to HTTP via turso CLI batching with sqlite attachment is heavy;
        # use @libsql via subprocess node instead
        return upsert_turso_node(events)

    db_url, token = resolve_turso_creds()
    client = create_client_sync(url=db_url, auth_token=token)
    try:
        rows = client.execute("SELECT event_date, category, title FROM event").rows
        existing = {(r[0], r[1], r[2]) for r in rows}
        inserted = updated = 0
        batch = []
        for event in events:
            key = (event["event_date"], event["category"], event["title"])
            if key in existing:
                batch.append(
                    (
                        """
                        UPDATE event
                        SET summary=?, symbols=?, source_name=?, source_url=?, source_note=?
                        WHERE event_date=? AND category=? AND title=?
                        """,
                        [
                            event["summary"],
                            event["symbols"],
                            event["source_name"],
                            event["source_url"],
                            event["source_note"],
                            event["event_date"],
                            event["category"],
                            event["title"],
                        ],
                    )
                )
                updated += 1
            else:
                batch.append(
                    (
                        """
                        INSERT INTO event
                          (event_date, category, title, summary, symbols, source_name, source_url, source_note)
                        VALUES (?,?,?,?,?,?,?,?)
                        """,
                        [
                            event["event_date"],
                            event["category"],
                            event["title"],
                            event["summary"],
                            event["symbols"],
                            event["source_name"],
                            event["source_url"],
                            event["source_note"],
                        ],
                    )
                )
                inserted += 1
                existing.add(key)
            if len(batch) >= 40:
                client.batch(batch)
                batch.clear()
        if batch:
            client.batch(batch)
        count = client.execute("SELECT COUNT(*) FROM event").rows[0][0]
        client.execute(
            "INSERT INTO meta(key,value) VALUES('event_count', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [str(count)],
        )
        return inserted, updated, int(count)
    finally:
        client.close()


def upsert_turso_node(events: list[dict]) -> tuple[int, int, int]:
    """Use the project's @libsql/client via a short node script."""
    payload = ROOT / "data-logs" / "events-upload-payload.json"
    payload.parent.mkdir(parents=True, exist_ok=True)
    payload.write_text(json.dumps(events, ensure_ascii=False), encoding="utf-8")
    script = ROOT / "data-logs" / "upload-events.mjs"
    script.write_text(
        """
import { createClient } from "@libsql/client";
import fs from "node:fs";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
const events = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const client = createClient({ url, authToken });

const existingRows = await client.execute("SELECT event_date, category, title FROM event");
const existing = new Set(existingRows.rows.map((r) => `${r.event_date}\\t${r.category}\\t${r.title}`));
let inserted = 0;
let updated = 0;
const stmts = [];
for (const event of events) {
  const key = `${event.event_date}\\t${event.category}\\t${event.title}`;
  if (existing.has(key)) {
    stmts.push({
      sql: `UPDATE event SET summary=?, symbols=?, source_name=?, source_url=?, source_note=?
            WHERE event_date=? AND category=? AND title=?`,
      args: [event.summary, event.symbols, event.source_name, event.source_url, event.source_note,
             event.event_date, event.category, event.title],
    });
    updated += 1;
  } else {
    stmts.push({
      sql: `INSERT INTO event (event_date, category, title, summary, symbols, source_name, source_url, source_note)
            VALUES (?,?,?,?,?,?,?,?)`,
      args: [event.event_date, event.category, event.title, event.summary, event.symbols,
             event.source_name, event.source_url, event.source_note],
    });
    inserted += 1;
    existing.add(key);
  }
  if (stmts.length >= 40) {
    await client.batch(stmts, "write");
    stmts.length = 0;
  }
}
if (stmts.length) await client.batch(stmts, "write");
const count = Number((await client.execute("SELECT COUNT(*) AS n FROM event")).rows[0].n);
await client.execute({
  sql: `INSERT INTO meta(key,value) VALUES('event_count', ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  args: [String(count)],
});
console.log(JSON.stringify({ inserted, updated, count }));
client.close();
""",
        encoding="utf-8",
    )
    db_url, token = resolve_turso_creds()
    env = os.environ.copy()
    env["TURSO_DATABASE_URL"] = db_url
    env["TURSO_AUTH_TOKEN"] = token
    import subprocess

    result = subprocess.run(
        ["node", str(script), str(payload)],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        sys.stderr.write(result.stderr)
        raise SystemExit(result.returncode)
    data = json.loads(result.stdout.strip().splitlines()[-1])
    return data["inserted"], data["updated"], data["count"]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--local", action="append", default=[])
    parser.add_argument("--turso", action="store_true")
    args = parser.parse_args()
    if not args.local and not args.turso:
        raise SystemExit("pass --local PATH and/or --turso")
    events = load_events()
    print(f"events.json {len(events)} 条", flush=True)
    for path in args.local:
        inserted, updated, count = upsert_sqlite(Path(path), events)
        print(f"local {path}: +{inserted} ~{updated} total={count}", flush=True)
    if args.turso:
        resolve_turso_creds()
        inserted, updated, count = upsert_turso(events)
        print(f"turso: +{inserted} ~{updated} total={count}", flush=True)


if __name__ == "__main__":
    main()
