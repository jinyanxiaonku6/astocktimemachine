#!/usr/bin/env python3
"""Fill data/market.sqlite from public sources.

The database is the contract with the web app. Prices are daily and
unadjusted. Bars before an index launch date are deleted, even when the
vendor backfills them.

Examples:
  python scripts/import_market.py --fresh
  python scripts/import_market.py --only-events
  python scripts/import_market.py --codes 600519,000001
"""

from __future__ import annotations

import argparse
import json
import socket
import sqlite3
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

from sources import AkSharePublicSource, Bar, MarketSource, market_of

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "market.sqlite"
EVENTS_PATH = ROOT / "data" / "events.json"
NAMES_PATH = ROOT / "data" / "name_history.json"
PRICE_START = "20041201"

# Public release dates. History before these dates is vendor backfill.
INDICES: list[tuple[str, str, str, int]] = [
    ("sh000001", "上证综指", "1991-07-15", 1),
    ("sz399001", "深证成指", "1995-01-23", 2),
    ("sh000016", "上证50", "2004-01-02", 3),
    ("sh000300", "沪深300", "2005-04-08", 4),
    ("sh000905", "中证500", "2007-01-15", 5),
    ("sz399006", "创业板指", "2010-06-01", 6),
    ("sh000852", "中证1000", "2014-10-17", 7),
    ("sh000688", "科创50", "2020-07-23", 8),
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS index_info (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  launch_date TEXT NOT NULL,
  sort_order INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS index_daily (
  code TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL,
  amount REAL,
  PRIMARY KEY (code, trade_date)
);
CREATE TABLE IF NOT EXISTS industry_info (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS industry_daily (
  code TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL,
  amount REAL,
  PRIMARY KEY (code, trade_date)
);
CREATE TABLE IF NOT EXISTS stock (
  code TEXT PRIMARY KEY,
  market TEXT NOT NULL,
  name TEXT NOT NULL,
  list_date TEXT,
  delist_date TEXT,
  sw_code TEXT,
  sw_name TEXT,
  csi300_in_date TEXT,
  list_date_source TEXT
);
CREATE TABLE IF NOT EXISTS stock_name (
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_pit INTEGER NOT NULL,
  source_note TEXT,
  PRIMARY KEY (code, start_date)
);
CREATE TABLE IF NOT EXISTS stock_daily (
  code TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL,
  amount REAL,
  turnover REAL,
  PRIMARY KEY (code, trade_date)
);
CREATE TABLE IF NOT EXISTS trading_day (
  trade_date TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY,
  event_date TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  symbols TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL,
  source_url TEXT,
  source_note TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fetch_log (
  code TEXT PRIMARY KEY,
  end_date TEXT NOT NULL,
  status TEXT NOT NULL,
  bars INTEGER NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_date ON event(event_date);
CREATE INDEX IF NOT EXISTS idx_stock_daily_date ON stock_daily(trade_date);
CREATE INDEX IF NOT EXISTS idx_index_daily_date ON index_daily(trade_date);
"""


def shanghai_today() -> str:
    now = datetime.now(timezone.utc) + timedelta(hours=8)
    return now.strftime("%Y-%m-%d")


def compact(iso: str) -> str:
    return iso.replace("-", "")


def connect(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.executescript(SCHEMA)
    return conn


def replace_bars(
    conn: sqlite3.Connection,
    table: str,
    code: str,
    bars: list[Bar],
    with_turnover: bool,
) -> None:
    conn.execute(f"DELETE FROM {table} WHERE code = ?", (code,))
    if not bars:
        return
    if with_turnover:
        sql = f"""
        INSERT INTO {table}
          (code, trade_date, open, high, low, close, volume, amount, turnover)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """
        rows = [
            (code, bar.trade_date, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.amount, bar.turnover)
            for bar in bars
        ]
    else:
        sql = f"""
        INSERT INTO {table}
          (code, trade_date, open, high, low, close, volume, amount)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """
        rows = [
            (code, bar.trade_date, bar.open, bar.high, bar.low, bar.close, bar.volume, bar.amount)
            for bar in bars
        ]
    conn.executemany(sql, rows)


def load_indices(conn: sqlite3.Connection, source: MarketSource, today: str) -> None:
    print("指数", flush=True)
    conn.execute("DELETE FROM index_info")
    conn.execute("DELETE FROM index_daily")
    end = compact(today)
    for symbol, name, launch, order in INDICES:
        try:
            bars = [
                bar
                for bar in source.index_daily(symbol, "19900101", end)
                if launch <= bar.trade_date <= today
            ]
        except Exception as exc:  # noqa: BLE001
            print(f"  失败 {symbol} {name}: {exc}", flush=True)
            continue
        if not bars:
            print(f"  空数据 {symbol} {name}", flush=True)
            continue
        conn.execute(
            "INSERT INTO index_info (code, name, launch_date, sort_order) VALUES (?, ?, ?, ?)",
            (symbol, name, launch, order),
        )
        replace_bars(conn, "index_daily", symbol, bars, with_turnover=False)
        print(f"  {name} {bars[0].trade_date} → {bars[-1].trade_date}  {len(bars)} 根", flush=True)
    conn.execute("DELETE FROM trading_day")
    conn.execute(
        """
        INSERT INTO trading_day (trade_date)
        SELECT trade_date FROM index_daily WHERE code = 'sh000001'
        """
    )
    count = conn.execute("SELECT COUNT(*) FROM trading_day").fetchone()[0]
    if count < 1000:
        raise SystemExit("上证综指交易日太少，指数下载可能失败了。")


def load_industries(conn: sqlite3.Connection, source: AkSharePublicSource, today: str) -> dict[str, tuple[str, str]]:
    print("申万一级行业指数", flush=True)
    conn.execute("DELETE FROM industry_info")
    conn.execute("DELETE FROM industry_daily")
    membership = source.sw_membership()
    for series in source.sw_industries():
        bars = [bar for bar in series.bars if bar.trade_date <= today]
        if not bars:
            print(f"  空数据 {series.code} {series.name}", flush=True)
            continue
        conn.execute(
            "INSERT INTO industry_info (code, name, start_date) VALUES (?, ?, ?)",
            (series.code, series.name, bars[0].trade_date),
        )
        replace_bars(conn, "industry_daily", series.code, bars, with_turnover=False)
        print(f"  {series.name} {bars[0].trade_date} → {bars[-1].trade_date}", flush=True)
    print(f"  行业归属 {len(membership)} 只", flush=True)
    return {code: (item.industry_code, item.industry_name) for code, item in membership.items()}


def load_stock_reference(
    conn: sqlite3.Connection,
    source: MarketSource,
    industries: dict[str, tuple[str, str]],
    universe: str,
) -> list[str]:
    print(f"股票池与上市/退市日（{universe}）", flush=True)
    try:
        constituents = {item.code: item for item in source.csi300_constituents()}
    except Exception as exc:  # noqa: BLE001
        print(f"  沪深300成分读取失败，忽略：{exc}", flush=True)
        constituents = {}
    if universe == "csi300":
        listings = source.listings()
        wanted = sorted(constituents)
    else:
        listings = source.all_a_share_listings()
        wanted = sorted(listings)
    coverage_start = "2005-01-01"
    conn.execute("DELETE FROM stock")
    codes: list[str] = []
    missing_list_date = 0
    skipped_old = 0
    delisted = 0
    for code in wanted:
        listing = listings.get(code)
        constituent = constituents.get(code)
        industry = industries.get(code)
        if listing is None:
            missing_list_date += 1
            name = (constituent.name if constituent else "") or code
            list_date = None
            list_source = None
            delist_date = None
        else:
            name = listing.name
            list_date = listing.list_date
            list_source = listing.source
            delist_date = listing.delist_date
        if delist_date and delist_date < coverage_start:
            skipped_old += 1
            continue
        if delist_date:
            delisted += 1
        try:
            market = market_of(code)
        except ValueError:
            continue
        conn.execute(
            """
            INSERT INTO stock
              (code, market, name, list_date, delist_date, sw_code, sw_name, csi300_in_date, list_date_source)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                code,
                market,
                name,
                list_date,
                delist_date,
                industry[0] if industry else None,
                industry[1] if industry else None,
                constituent.in_date if constituent else None,
                list_source,
            ),
        )
        codes.append(code)
    print(
        f"  股票 {len(codes)} 只（其中已退市 {delisted} 只），2005 年前退市跳过 {skipped_old} 只，缺上市日 {missing_list_date} 只",
        flush=True,
    )
    if len(codes) < 200:
        raise SystemExit("股票数量异常，停止下载行情。")
    return codes


def price_is_current(conn: sqlite3.Connection, code: str, today: str) -> bool:
    row = conn.execute(
        "SELECT status FROM fetch_log WHERE code = ? AND end_date >= ?",
        (code, today),
    ).fetchone()
    if row is not None:
        return True
    row = conn.execute(
        "SELECT MAX(trade_date), COUNT(*) FROM stock_daily WHERE code = ?",
        (code,),
    ).fetchone()
    if row is None or row[0] is None or row[1] < 30:
        return False
    return str(row[0]) >= today


def download_prices(
    conn: sqlite3.Connection,
    source: MarketSource,
    codes: list[str],
    today: str,
    workers: int,
    pause: float,
) -> None:
    pending = [code for code in codes if not price_is_current(conn, code, today)]
    print(f"个股日线 {len(pending)} 只待下载，{len(codes) - len(pending)} 只已完成（断点）", flush=True)
    names = dict(conn.execute("SELECT code, name FROM stock"))
    refs = {
        row[0]: (row[1], row[2])
        for row in conn.execute("SELECT code, list_date, delist_date FROM stock")
    }
    failures: list[str] = []
    done = 0
    total_bars = 0
    started = time.time()

    def fetch(code: str) -> tuple[str, list[Bar] | None, str | None]:
        last = "unknown"
        for attempt in range(6):
            try:
                time.sleep(pause)
                bars = [bar for bar in source.stock_daily(code, PRICE_START, compact(today)) if bar.trade_date <= today]
                return code, bars, None
            except Exception as exc:  # noqa: BLE001
                last = f"{type(exc).__name__}: {exc}"
                time.sleep(min(120, 5 * 2**attempt))
        return code, None, last

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [pool.submit(fetch, code) for code in pending]
        for future in as_completed(futures):
            code, bars, error = future.result()
            done += 1
            if error:
                failures.append(f"{code} {error}")
                print(f"  [{done}/{len(pending)}] {code} 失败 {error}", flush=True)
                continue
            list_date, delist_date = refs.get(code, (None, None))
            bars = bars or []
            if list_date:
                bars = [bar for bar in bars if bar.trade_date >= list_date]
            if delist_date:
                bars = [bar for bar in bars if bar.trade_date < delist_date]
            conn.execute("BEGIN")
            replace_bars(conn, "stock_daily", code, bars, with_turnover=True)
            conn.execute(
                """
                INSERT INTO fetch_log (code, end_date, status, bars, fetched_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(code) DO UPDATE SET end_date = excluded.end_date, status = excluded.status,
                  bars = excluded.bars, fetched_at = excluded.fetched_at
                """,
                (code, today, "ok" if bars else "empty", len(bars), datetime.now(timezone.utc).isoformat(timespec="seconds")),
            )
            conn.execute("COMMIT")
            total_bars += len(bars)
            elapsed = time.time() - started
            eta = elapsed / done * (len(pending) - done)
            span = f"{bars[0].trade_date} → {bars[-1].trade_date}" if bars else "无数据"
            print(
                f"  [{done}/{len(pending)}] {code} {names.get(code, '')} {span} {len(bars)}  累计 {total_bars} 根  ETA {eta/60:.0f} 分钟",
                flush=True,
            )
    failure_path = ROOT / "data" / "import_failures.txt"
    failure_path.write_text("\n".join(failures), encoding="utf-8")
    print(f"行情结束，失败 {len(failures)} 只。详见 {failure_path}", flush=True)


def fill_missing_list_dates(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        """
        SELECT s.code, MIN(d.trade_date)
        FROM stock s
        JOIN stock_daily d ON d.code = s.code
        WHERE s.list_date IS NULL
        GROUP BY s.code
        """
    ).fetchall()
    for code, first in rows:
        conn.execute(
            """
            UPDATE stock
            SET list_date = ?, list_date_source = 'first_bar_in_download_window'
            WHERE code = ?
            """,
            (first, code),
        )
    if rows:
        print(f"用首根K线近似上市日 {len(rows)} 只（下载窗口起点附近的旧股票会被标成窗口首日）", flush=True)


def load_names(conn: sqlite3.Connection) -> None:
    conn.execute("DELETE FROM stock_name")
    curated = json.loads(NAMES_PATH.read_text(encoding="utf-8"))
    by_code: dict[str, list[dict]] = {}
    for row in curated:
        by_code.setdefault(row["code"], []).append(row)
    for code, rows in by_code.items():
        rows.sort(key=lambda item: item["startDate"])
        for index, row in enumerate(rows):
            end = row.get("endDate")
            nxt = rows[index + 1]["startDate"] if index + 1 < len(rows) else None
            if end and nxt and end != nxt:
                raise SystemExit(f"简称区间不连续：{code} {end} / {nxt}")
            if end and row["startDate"] >= end:
                raise SystemExit(f"简称区间无效：{code}")
            conn.execute(
                """
                INSERT INTO stock_name (code, name, start_date, end_date, is_pit, source_note)
                VALUES (?, ?, ?, ?, 1, ?)
                """,
                (code, row["name"], row["startDate"], end, row.get("sourceNote")),
            )
    for code, name, list_date in conn.execute("SELECT code, name, list_date FROM stock"):
        exists = conn.execute("SELECT 1 FROM stock_name WHERE code = ? LIMIT 1", (code,)).fetchone()
        if exists or not list_date:
            continue
        conn.execute(
            """
            INSERT INTO stock_name (code, name, start_date, end_date, is_pit, source_note)
            VALUES (?, ?, ?, NULL, 0, ?)
            """,
            (code, name, list_date, "现行简称。本库没有这条更名记录。"),
        )


def load_events(conn: sqlite3.Connection, today: str) -> None:
    events = json.loads(EVENTS_PATH.read_text(encoding="utf-8"))
    allowed = {"policy", "industry", "company", "market"}
    conn.execute("DELETE FROM event")
    for event in events:
        if event["category"] not in allowed:
            raise SystemExit(f"事件分类无效：{event}")
        if not event["eventDate"] or not event["title"] or not event["sourceName"]:
            raise SystemExit(f"事件缺字段：{event}")
        if event["eventDate"] > today:
            raise SystemExit(f"事件日期在未来：{event['eventDate']} {event['title']}")
        symbols = ",".join(
            part.strip() for part in str(event.get("symbols") or "").replace("，", ",").split(",") if part.strip()
        )
        conn.execute(
            """
            INSERT INTO event
              (event_date, category, title, summary, symbols, source_name, source_url, source_note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                event["eventDate"],
                event["category"],
                event["title"],
                event["summary"],
                symbols,
                event["sourceName"],
                event.get("sourceUrl") or None,
                event.get("sourceNote") or None,
            ),
        )
    print(f"大事记 {len(events)} 条", flush=True)


def write_meta(conn: sqlite3.Connection, today: str, source: MarketSource) -> None:
    import akshare

    stock_count = conn.execute("SELECT COUNT(*) FROM stock").fetchone()[0]
    bar_count = conn.execute("SELECT COUNT(*) FROM stock_daily").fetchone()[0]
    event_count = conn.execute("SELECT COUNT(*) FROM event").fetchone()[0]
    price_max = conn.execute("SELECT MAX(trade_date) FROM trading_day").fetchone()[0]
    values = {
        "built_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "as_of_download": today,
        "price_adjust": "none",
        "price_vendor": source.name,
        "akshare_version": akshare.__version__,
        "stock_count": str(stock_count),
        "stock_bar_count": str(bar_count),
        "event_count": str(event_count),
        "price_max": price_max or "",
        "coverage_from": "2005-01-01",
        "note": "个股为不复权日线。指数在发布日前的回补点位已删除。股票池是沪深北全部A股（含交易所公布的终止上市公司），按上市日和退市日决定观察日能看到哪些股票。",
    }
    for key, value in values.items():
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def finish(conn: sqlite3.Connection) -> None:
    conn.commit()
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("VACUUM")
    conn.commit()


def main() -> None:
    parser = argparse.ArgumentParser(description="把公开行情写入行情时光机的 SQLite")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--fresh", action="store_true", help="删除已有库再全量下载")
    parser.add_argument("--skip-prices", action="store_true")
    parser.add_argument("--only-events", action="store_true")
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--pause", type=float, default=0.6, help="每次请求前每个线程停顿秒数")
    parser.add_argument("--universe", choices=["all", "csi300"], default="all", help="all=沪深北全部A股含退市")
    parser.add_argument("--skip-reference", action="store_true", help="续跑时沿用库里已有的指数/行业/股票池")
    parser.add_argument("--codes", default="", help="只下载这些股票，逗号分隔")
    parser.add_argument("--end", default="", help="YYYY-MM-DD 或 YYYYMMDD，默认上海今天")
    args = parser.parse_args()

    socket.setdefaulttimeout(60)
    today = args.end
    if not today:
        today = shanghai_today()
    elif len(today) == 8:
        today = f"{today[0:4]}-{today[4:6]}-{today[6:8]}"
    print(f"观察数据截止 {today}", flush=True)

    if args.fresh and args.db.exists():
        args.db.unlink()
        for suffix in ("-wal", "-shm"):
            side = Path(str(args.db) + suffix)
            if side.exists():
                side.unlink()

    source = AkSharePublicSource()
    conn = connect(args.db)
    try:
        if args.only_events:
            load_names(conn)
            load_events(conn, today)
            write_meta(conn, today, source)
        else:
            if args.skip_reference and conn.execute("SELECT COUNT(*) FROM stock").fetchone()[0] > 0:
                codes = [row[0] for row in conn.execute("SELECT code FROM stock ORDER BY code")]
                print(f"沿用已有股票池 {len(codes)} 只", flush=True)
            else:
                load_indices(conn, source, today)
                conn.commit()
                industries = load_industries(conn, source, today)
                conn.commit()
                codes = load_stock_reference(conn, source, industries, args.universe)
                conn.commit()
            if args.codes.strip():
                wanted = {part.strip().zfill(6) for part in args.codes.split(",") if part.strip()}
                codes = [code for code in codes if code in wanted]
            conn.commit()
            if not args.skip_prices:
                download_prices(conn, source, codes, today, args.workers, args.pause)
                fill_missing_list_dates(conn)
            load_names(conn)
            load_events(conn, today)
            write_meta(conn, today, source)
        finish(conn)
    except Exception:
        traceback.print_exc()
        conn.rollback()
        raise
    finally:
        conn.close()
    print(f"已写入 {args.db}", flush=True)


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main()
