#!/usr/bin/env python3
"""Turn the importer's SQLite into the read-optimised database the web app
(and Turso) serves.

Why: Turso bills rows read. The importer's layout made a date view look back
per stock. Here every stock bar carries its own prev_close/pct (previous bar
of the same stock, never a later one), the bars are clustered by
(trade_date, code), and per-day breadth is precomputed, so one date view reads
only that day's rows, or just the top N through an index.

  python scripts/build_online_db.py --src data/market-full.sqlite --out data/online.sqlite

The output is VACUUMed, integrity-checked and left in WAL mode, which
`turso db import` requires.
"""

from __future__ import annotations

import argparse
import sqlite3
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE index_info (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, launch_date TEXT NOT NULL, sort_order INTEGER NOT NULL
);
CREATE TABLE index_daily (
  code TEXT NOT NULL, trade_date TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume REAL, amount REAL,
  PRIMARY KEY (code, trade_date)
);
CREATE TABLE industry_info (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, start_date TEXT NOT NULL
);
CREATE TABLE industry_daily (
  code TEXT NOT NULL, trade_date TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume REAL, amount REAL,
  PRIMARY KEY (code, trade_date)
);
CREATE TABLE stock (
  code TEXT PRIMARY KEY, market TEXT NOT NULL, name TEXT NOT NULL,
  list_date TEXT, delist_date TEXT, sw_code TEXT, sw_name TEXT,
  csi300_in_date TEXT, list_date_source TEXT
);
CREATE TABLE stock_name (
  code TEXT NOT NULL, name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT,
  is_pit INTEGER NOT NULL, source_note TEXT,
  PRIMARY KEY (code, start_date)
);
-- Clustered by day: a date view is one contiguous range.
CREATE TABLE stock_daily (
  trade_date TEXT NOT NULL,
  code TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume REAL, amount REAL, turnover REAL,
  prev_close REAL,
  pct REAL,
  PRIMARY KEY (trade_date, code)
) WITHOUT ROWID;
CREATE TABLE trading_day (trade_date TEXT PRIMARY KEY);
-- Breadth of the stocks that were listed on each trading day.
CREATE TABLE day_stats (
  trade_date TEXT PRIMARY KEY,
  listed INTEGER NOT NULL,
  traded INTEGER NOT NULL,
  up INTEGER NOT NULL,
  down INTEGER NOT NULL,
  flat INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE event (
  id INTEGER PRIMARY KEY, event_date TEXT NOT NULL, category TEXT NOT NULL,
  title TEXT NOT NULL, summary TEXT NOT NULL, symbols TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL, source_url TEXT, source_note TEXT
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

INDEXES = """
CREATE INDEX idx_stock_daily_code ON stock_daily(code, trade_date);
CREATE INDEX idx_stock_daily_pct ON stock_daily(trade_date, pct);
CREATE INDEX idx_stock_daily_amount ON stock_daily(trade_date, amount);
CREATE INDEX idx_stock_sw ON stock(sw_name, code);
CREATE INDEX idx_stock_list ON stock(list_date);
CREATE INDEX idx_stock_delist ON stock(delist_date);
CREATE INDEX idx_index_daily_date ON index_daily(trade_date);
CREATE INDEX idx_industry_daily_date ON industry_daily(trade_date);
CREATE INDEX idx_event_date ON event(event_date);
"""

FLAT = 1e-12


def log(message: str, started: float) -> None:
    print(f"[{time.time() - started:7.1f}s] {message}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    started = time.time()
    tmp = args.out.with_suffix(args.out.suffix + ".building")
    for path in (tmp, Path(str(tmp) + "-wal"), Path(str(tmp) + "-shm"), Path(str(tmp) + "-journal")):
        path.unlink(missing_ok=True)

    conn = sqlite3.connect(tmp, isolation_level=None)
    conn.execute("PRAGMA journal_mode=OFF")
    conn.execute("PRAGMA synchronous=OFF")
    conn.execute("PRAGMA cache_size=-2000000")
    conn.execute("PRAGMA temp_store=FILE")
    conn.executescript(SCHEMA)
    conn.execute("ATTACH DATABASE ? AS src", (str(args.src),))
    conn.execute("BEGIN")
    for table in ("index_info", "index_daily", "industry_info", "industry_daily", "stock", "stock_name",
                  "trading_day", "event", "meta"):
        conn.execute(f"INSERT INTO main.{table} SELECT * FROM src.{table}")
        log(f"{table} {conn.execute(f'SELECT COUNT(*) FROM main.{table}').fetchone()[0]}", started)

    conn.execute(
        """
        INSERT INTO main.stock_daily
          (trade_date, code, open, high, low, close, volume, amount, turnover, prev_close, pct)
        SELECT trade_date, code, open, high, low, close, volume, amount, turnover, prev_close,
               CASE WHEN prev_close IS NULL OR prev_close = 0 THEN NULL
                    ELSE (close - prev_close) / prev_close END
        FROM (
          SELECT d.trade_date, d.code, d.open, d.high, d.low, d.close, d.volume, d.amount, d.turnover,
                 LAG(d.close) OVER (PARTITION BY d.code ORDER BY d.trade_date) AS prev_close
          FROM src.stock_daily d
          JOIN src.stock s ON s.code = d.code
        )
        ORDER BY trade_date, code
        """
    )
    log(f"stock_daily {conn.execute('SELECT COUNT(*) FROM main.stock_daily').fetchone()[0]}", started)

    # listed: list_date <= day < delist_date (exactly the rule the app uses).
    conn.execute(
        f"""
        INSERT INTO main.day_stats (trade_date, listed, traded, up, down, flat)
        SELECT t.trade_date,
               (SELECT COUNT(*) FROM main.stock s
                 WHERE s.list_date IS NOT NULL AND s.list_date <= t.trade_date
                   AND (s.delist_date IS NULL OR s.delist_date > t.trade_date)),
               COALESCE(a.traded, 0), COALESCE(a.up, 0), COALESCE(a.down, 0), COALESCE(a.flat, 0)
        FROM main.trading_day t
        LEFT JOIN (
          SELECT trade_date, COUNT(*) AS traded,
                 SUM(pct > {FLAT}) AS up,
                 SUM(pct < -{FLAT}) AS down,
                 SUM(pct IS NULL OR ABS(pct) <= {FLAT}) AS flat
          FROM main.stock_daily GROUP BY trade_date
        ) a ON a.trade_date = t.trade_date
        WHERE t.trade_date >= '2004-12-01'
        """
    )
    log("day_stats", started)
    conn.execute("COMMIT")
    conn.execute("DETACH DATABASE src")
    conn.executescript(INDEXES)
    log("indexes", started)
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('schema', 'online-v1') "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
    conn.execute("ANALYZE")
    conn.execute("VACUUM")
    log("vacuum", started)
    result = conn.execute("PRAGMA integrity_check").fetchall()[0][0]
    log(f"integrity_check {result}", started)
    if result != "ok":
        raise SystemExit("integrity_check failed")
    conn.close()
    conn = sqlite3.connect(tmp, isolation_level=None)
    mode = conn.execute("PRAGMA journal_mode=WAL").fetchall()[0][0]
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
    conn.close()
    log(f"journal_mode {mode}", started)
    tmp.replace(args.out)
    for suffix in ("-wal", "-shm"):
        side = Path(str(tmp) + suffix)
        if side.exists():
            side.replace(Path(str(args.out) + suffix))
    log(f"wrote {args.out} {args.out.stat().st_size / 1e6:.1f} MB", started)


if __name__ == "__main__":
    main()
