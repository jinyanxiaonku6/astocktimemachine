#!/usr/bin/env python3
"""Reusable incremental market-data updater for 股票时光机 (AGENTS.md 12-step pipeline).

Appends newly closed trading days to local data/online.sqlite and/or Turso
`hangqing-time-machine` using INSERT OR IGNORE (never DELETE/DROP/full-overwrite,
never modifies POOL_END in lib/challenge/game.ts).

Examples:
  # Check current Turso dates vs latest closed trading day (no writes):
  python scripts/incremental_update.py --turso --dry-run

  # Update local SQLite only (auto-backups first):
  python scripts/incremental_update.py --local data/online.sqlite

  # Update Turso directly (stages into data-logs/incremental/staging.sqlite first):
  python scripts/incremental_update.py --turso

  # Update both local and Turso up to a specific date:
  python scripts/incremental_update.py --local data/online.sqlite --turso --end 2026-12-18
"""
from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import akshare as ak  # noqa: E402
import requests  # noqa: E402

from build_market_cap import series_for  # noqa: E402
from fetch_share_capital import fetch_one as fetch_share_capital_one  # noqa: E402
from import_corporate_actions import (  # noqa: E402
    action_key_of,
    fetch_dividends_em,
    fetch_rights_em,
    norm_date,
    to_float,
)
from sources import AkSharePublicSource, Bar, bars_from_frame, market_of, sina_symbol  # noqa: E402

TURSO_HELPER = ROOT / "scripts" / "turso_batch_exec.mjs"
LOG_DIR = ROOT / "data-logs" / "incremental"

AUDIT_QUERIES = {
    "trading_day": "SELECT COUNT(*) AS n, MAX(trade_date) AS mx FROM trading_day",
    "stock": "SELECT COUNT(*) AS n FROM stock",
    "stock_daily": "SELECT MAX(trade_date) AS mx FROM stock_daily",
    "index_daily": "SELECT MAX(trade_date) AS mx FROM index_daily",
    "industry_daily": "SELECT MAX(trade_date) AS mx FROM industry_daily",
    "sw_sub_industry_daily": "SELECT MAX(trade_date) AS mx FROM sw_sub_industry_daily",
    "day_stats": "SELECT MAX(trade_date) AS mx FROM day_stats",
    "corporate_action": "SELECT COUNT(*) AS n, MAX(ex_date) AS mx FROM corporate_action",
    "meta": "SELECT key, value FROM meta WHERE key IN ('price_max','as_of_download','stock_bar_count','stock_count','incremental_updated_at')",
}


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def turso_queries(queries: dict[str, str]) -> dict[str, list[dict]]:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = LOG_DIR / "_tmp_queries.json"
    tmp.write_text(json.dumps(queries, ensure_ascii=False), encoding="utf-8")
    res = subprocess.run(
        ["node", str(TURSO_HELPER), "--queries", str(tmp)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Turso query failed: {res.stderr.strip()}")
    return json.loads(res.stdout.strip().splitlines()[-1])


def turso_exec(statements: list[dict], batch_size: int = 150) -> dict:
    if not statements:
        return {"statements": 0, "batches": 0, "rowsAffected": 0}
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = LOG_DIR / "_tmp_exec.jsonl"
    with tmp.open("w", encoding="utf-8") as fh:
        for stmt in statements:
            fh.write(json.dumps(stmt, ensure_ascii=False) + "\n")
    res = subprocess.run(
        ["node", str(TURSO_HELPER), "--exec", str(tmp), "--batch", str(batch_size)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Turso exec failed: {res.stderr.strip()}")
    return json.loads(res.stdout.strip().splitlines()[-1])


def sqlite_audit(db_path: Path) -> dict[str, list[dict]]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        out: dict[str, list[dict]] = {}
        for k, sql in AUDIT_QUERIES.items():
            out[k] = [dict(r) for r in conn.execute(sql).fetchall()]
        return out
    finally:
        conn.close()


def summary_dates(audit: dict[str, list[dict]]) -> dict[str, str | None]:
    return {
        tbl: (audit[tbl][0].get("mx") if audit.get(tbl) else None)
        for tbl in (
            "trading_day",
            "stock_daily",
            "index_daily",
            "industry_daily",
            "sw_sub_industry_daily",
            "day_stats",
            "corporate_action",
        )
    }


def fetch_sina_index(symbol: str, start: str, end: str) -> list[Bar]:
    fn = getattr(ak, "index_zh_daily_sina", None) or getattr(ak, "stock_zh_index_daily", None)
    if fn is None:
        raise RuntimeError("AkShare missing index_zh_daily_sina / stock_zh_index_daily")
    frame = fn(symbol=symbol)
    return bars_from_frame(
        frame,
        {"date": "date", "open": "open", "high": "high", "low": "low", "close": "close", "volume": "volume"},
        start.replace("-", ""),
        end.replace("-", ""),
    )


def fetch_sina_stock(code: str, start: str, end: str) -> list[Bar]:
    fn = getattr(ak, "stock_zh_a_hist_sina", None) or getattr(ak, "stock_zh_a_daily", None)
    if fn is None:
        raise RuntimeError("AkShare missing stock_zh_a_hist_sina / stock_zh_a_daily")
    frame = fn(
        symbol=sina_symbol(code),
        start_date=start.replace("-", ""),
        end_date=end.replace("-", ""),
        adjust="",
    )
    return bars_from_frame(
        frame,
        {
            "date": "date",
            "open": "open",
            "high": "high",
            "low": "low",
            "close": "close",
            "volume": "volume",
            "amount": "amount",
            "turnover": "turnover",
        },
        start.replace("-", ""),
        end.replace("-", ""),
    )


def fetch_h00300_bars(start: str, end: str) -> list[Bar]:
    url = "https://www.csindex.com.cn/csindex-home/perf/index-perf"
    r = requests.get(
        url,
        params={"indexCode": "H00300", "startDate": start.replace("-", ""), "endDate": end.replace("-", "")},
        timeout=60,
    )
    r.raise_for_status()
    data = r.json().get("data") or []
    bars: list[Bar] = []
    for item in data:
        d = norm_date(item.get("tradeDate"))
        close = to_float(item.get("close"), default=None)  # type: ignore[arg-type]
        if not d or close is None or close <= 0:
            continue
        bars.append(
            Bar(
                trade_date=d,
                open=to_float(item.get("open"), default=close),
                high=to_float(item.get("high"), default=close),
                low=to_float(item.get("low"), default=close),
                close=close,
                volume=to_float(item.get("tradingVol"), default=None),  # type: ignore[arg-type]
                amount=to_float(item.get("tradingValue"), default=None),  # type: ignore[arg-type]
            )
        )
    bars.sort(key=lambda b: b.trade_date)
    return bars


def fetch_sw_bars(code: str, start: str, end: str) -> list[Bar]:
    frame = ak.index_hist_sw(symbol=code, period="day")
    return bars_from_frame(
        frame,
        {
            "date": "日期",
            "open": "开盘",
            "high": "最高",
            "low": "最低",
            "close": "收盘",
            "volume": "成交量",
            "amount": "成交额",
        },
        start.replace("-", ""),
        end.replace("-", ""),
    )


def init_staging(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE trading_day (trade_date TEXT PRIMARY KEY);
        CREATE TABLE new_stock (
          code TEXT PRIMARY KEY, market TEXT NOT NULL, name TEXT NOT NULL,
          list_date TEXT, delist_date TEXT, sw_code TEXT, sw_name TEXT, list_date_source TEXT
        );
        CREATE TABLE stock_name (
          code TEXT NOT NULL, name TEXT NOT NULL, start_date TEXT NOT NULL,
          end_date TEXT, is_pit INTEGER NOT NULL, source_note TEXT,
          PRIMARY KEY (code, start_date)
        );
        CREATE TABLE index_daily (
          code TEXT NOT NULL, trade_date TEXT NOT NULL,
          open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
          volume REAL, amount REAL, PRIMARY KEY (code, trade_date)
        );
        CREATE TABLE industry_daily (
          code TEXT NOT NULL, trade_date TEXT NOT NULL,
          open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
          volume REAL, amount REAL, PRIMARY KEY (code, trade_date)
        );
        CREATE TABLE sw_sub_industry_daily (
          code TEXT NOT NULL, trade_date TEXT NOT NULL,
          open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
          volume REAL, amount REAL, PRIMARY KEY (code, trade_date)
        );
        CREATE TABLE stock_daily (
          trade_date TEXT NOT NULL, code TEXT NOT NULL,
          open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
          volume REAL, amount REAL, turnover REAL, prev_close REAL, pct REAL, total_mv REAL,
          PRIMARY KEY (trade_date, code)
        );
        CREATE TABLE corporate_action (
          action_key TEXT PRIMARY KEY, code TEXT NOT NULL, ex_date TEXT NOT NULL,
          record_date TEXT, pay_date TEXT,
          cash_per_10 REAL NOT NULL DEFAULT 0, bonus_per_10 REAL NOT NULL DEFAULT 0,
          transfer_per_10 REAL NOT NULL DEFAULT 0, rights_per_10 REAL NOT NULL DEFAULT 0,
          rights_price REAL, plan_progress TEXT, source TEXT NOT NULL, source_note TEXT
        );
        CREATE TABLE day_stats (
          trade_date TEXT PRIMARY KEY, listed INTEGER NOT NULL, traded INTEGER NOT NULL,
          up INTEGER NOT NULL, down INTEGER NOT NULL, flat INTEGER NOT NULL
        );
        """
    )
    return conn


def load_reference_metadata(local_path: Path | None, use_turso: bool) -> dict:
    queries = {
        "indices": "SELECT code, name, launch_date FROM index_info ORDER BY sort_order",
        "industries": "SELECT code, name, start_date FROM industry_info ORDER BY code",
        "sw_subs": "SELECT code, name, level, start_date, end_date FROM sw_sub_industry_info ORDER BY code",
        "stocks": "SELECT code, market, name, list_date, delist_date, sw_code, sw_name FROM stock ORDER BY code",
    }
    if local_path is not None:
        conn = sqlite3.connect(local_path)
        conn.row_factory = sqlite3.Row
        try:
            return {k: [dict(r) for r in conn.execute(sql).fetchall()] for k, sql in queries.items()}
        finally:
            conn.close()
    if use_turso:
        return turso_queries(queries)
    raise SystemExit("Pass --local <path> and/or --turso")


def load_prev_snapshots(local_path: Path | None, use_turso: bool, before_date: str) -> dict[str, tuple[float, float | None]]:
    """Return {code: (last_close, last_total_shares_estimate)} from latest bar <= before_date."""
    sql = (
        f"SELECT d.code, d.close, d.total_mv FROM stock_daily d "
        f"WHERE d.trade_date = (SELECT MAX(trade_date) FROM stock_daily WHERE trade_date <= '{before_date}')"
    )
    if local_path is not None:
        conn = sqlite3.connect(local_path)
        rows = conn.execute(sql).fetchall()
        conn.close()
        out = {}
        for code, close, mv in rows:
            shares = (mv / close) if (mv and close and close > 0) else None
            out[str(code)] = (float(close), shares)
        return out
    res = turso_queries({"snap": sql})["snap"]
    out = {}
    for r in res:
        close = float(r["close"])
        mv = r.get("total_mv")
        shares = (float(mv) / close) if (mv is not None and close > 0) else None
        out[str(r["code"])] = (close, shares)
    return out


def latest_shares_from_capital_db(capital_db: Path, as_of: str) -> dict[str, float]:
    if not capital_db.exists():
        return {}
    conn = sqlite3.connect(capital_db)
    rows = conn.execute(
        """
        SELECT c.code, c.total_shares
        FROM share_capital c
        JOIN (
          SELECT code, MAX(change_date) AS mx FROM share_capital WHERE change_date <= ? GROUP BY code
        ) m ON m.code = c.code AND m.mx = c.change_date
        """,
        (as_of,),
    ).fetchall()
    conn.close()
    return {str(c): float(s) for c, s in rows}


def run_update(args: argparse.Namespace) -> None:
    local_path = Path(args.local).resolve() if args.local else None
    if local_path and not local_path.exists():
        raise SystemExit(f"Local DB not found: {local_path}")
    if not local_path and not args.turso:
        raise SystemExit("Pass --local <path> and/or --turso")

    log(f"AkShare version: {ak.__version__}")
    audits: dict[str, dict[str, str | None]] = {}
    if local_path:
        audits["local"] = summary_dates(sqlite_audit(local_path))
        log(f"Local dates:  {json.dumps(audits['local'], ensure_ascii=False)}")
    if args.turso:
        audits["turso"] = summary_dates(turso_queries(AUDIT_QUERIES))
        log(f"Turso dates:  {json.dumps(audits['turso'], ensure_ascii=False)}")

    core_tables = ("trading_day", "stock_daily", "index_daily", "industry_daily", "sw_sub_industry_daily", "day_stats")
    lagging_dates = [d for side in audits.values() for t in core_tables if (d := side.get(t))]
    if not lagging_dates:
        raise SystemExit("Could not determine current max dates.")
    base_max = min(lagging_dates)
    ca_dates = [side.get("corporate_action") for side in audits.values() if side.get("corporate_action")]
    ca_max = min(ca_dates) if ca_dates else base_max

    cap_end = args.end or date.today().isoformat()
    lookback = (date.fromisoformat(base_max) - timedelta(days=14)).isoformat()
    sh_bars = fetch_sina_index("sh000001", lookback, cap_end)
    new_dates = [b.trade_date for b in sh_bars if b.trade_date > base_max and b.trade_date <= cap_end]
    latest_market = sh_bars[-1].trade_date if sh_bars else base_max

    log(f"Base max={base_max}, corporate_action max={ca_max}, latest sh000001={latest_market} (cap={cap_end})")
    if not new_dates:
        log("All target tables are already up to date — no new closed trading days to ingest.")
        return

    target_start, target_end = new_dates[0], new_dates[-1]
    log(f"New trading days to ingest ({len(new_dates)}): {target_start} .. {target_end} -> {new_dates}")
    if args.dry_run:
        log("[dry-run] Stopping before fetching or writing any rows.")
        return

    # Step 3: backup local DB before touching it
    if local_path and not args.no_backup:
        backup_dir = ROOT / "data-logs" / "backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        backup_path = backup_dir / f"{local_path.stem}.{time.strftime('%Y%m%d-%H%M%S')}.sqlite"
        log(f"Backing up local DB to {backup_path} …")
        shutil.copy2(local_path, backup_path)

    meta_ref = load_reference_metadata(local_path, args.turso)
    existing_stocks = {r["code"]: r for r in meta_ref["stocks"]}
    staging_path = Path(args.staging)
    stg = init_staging(staging_path)

    for d in new_dates:
        stg.execute("INSERT OR IGNORE INTO trading_day(trade_date) VALUES (?)", (d,))

    # Step 4a: Broad indices + csiH00300
    log("Fetching broad indices + csiH00300 …")
    for idx in meta_ref["indices"]:
        code = idx["code"]
        bars = fetch_h00300_bars(lookback, target_end) if code == "csiH00300" else fetch_sina_index(code, lookback, target_end)
        for b in bars:
            if b.trade_date > base_max and b.trade_date <= target_end:
                stg.execute(
                    "INSERT OR IGNORE INTO index_daily VALUES (?,?,?,?,?,?,?,?)",
                    (code, b.trade_date, b.open, b.high, b.low, b.close, b.volume, b.amount),
                )

    # Step 4b: Shenwan L1
    log(f"Fetching Shenwan L1 ({len(meta_ref['industries'])} codes) …")
    for ind in meta_ref["industries"]:
        code = ind["code"]
        try:
            bars = fetch_sw_bars(code, lookback, target_end)
            for b in bars:
                if b.trade_date > base_max and b.trade_date <= target_end:
                    stg.execute(
                        "INSERT OR IGNORE INTO industry_daily VALUES (?,?,?,?,?,?,?,?)",
                        (code, b.trade_date, b.open, b.high, b.low, b.close, b.volume, b.amount),
                    )
        except Exception as exc:  # noqa: BLE001
            log(f"  WARN SW L1 {code} failed: {exc}")

    # Step 4c: Shenwan L2/L3 (active sub-industries only unless --all-sw)
    active_sw_cutoff = (date.fromisoformat(base_max) - timedelta(days=35)).isoformat()
    sub_targets = [
        r for r in meta_ref["sw_subs"]
        if args.all_sw or (r.get("end_date") and r["end_date"] >= active_sw_cutoff)
    ]
    log(f"Fetching Shenwan L2/L3 ({len(sub_targets)} active / {len(meta_ref['sw_subs'])} total) …")
    sw_end_updates: list[tuple[str, str]] = []
    with ThreadPoolExecutor(max_workers=min(6, args.workers)) as pool:
        futs = {pool.submit(fetch_sw_bars, r["code"], lookback, target_end): r for r in sub_targets}
        for fut in as_completed(futs):
            r = futs[fut]
            try:
                bars = fut.result()
                added_dates = [b.trade_date for b in bars if b.trade_date > base_max and b.trade_date <= target_end]
                for b in bars:
                    if b.trade_date > base_max and b.trade_date <= target_end:
                        stg.execute(
                            "INSERT OR IGNORE INTO sw_sub_industry_daily VALUES (?,?,?,?,?,?,?,?)",
                            (r["code"], b.trade_date, b.open, b.high, b.low, b.close, b.volume, b.amount),
                        )
                if added_dates:
                    sw_end_updates.append((max(added_dates), r["code"]))
            except Exception as exc:  # noqa: BLE001
                log(f"  WARN SW sub {r['code']} failed: {exc}")

    # Step 5: New listings & delistings
    log("Checking exchange listings for new stocks / newly delisted stocks …")
    src = AkSharePublicSource()
    listings = src.all_a_share_listings()
    sw_map = src.sw_membership()
    new_codes: list[str] = []
    delist_updates: list[tuple[str, str]] = []
    for code, item in listings.items():
        if code not in existing_stocks:
            if item.list_date and item.list_date <= target_end:
                sw = sw_map.get(code)
                stg.execute(
                    "INSERT OR IGNORE INTO new_stock VALUES (?,?,?,?,?,?,?,?)",
                    (
                        code,
                        market_of(code),
                        item.name,
                        item.list_date,
                        item.delist_date,
                        sw.industry_code if sw else None,
                        sw.industry_name if sw else None,
                        item.source,
                    ),
                )
                stg.execute(
                    "INSERT OR IGNORE INTO stock_name VALUES (?,?,?,?,1,?)",
                    (code, item.name, item.list_date, None, f"{item.source} listing at update"),
                )
                existing_stocks[code] = {
                    "code": code,
                    "market": market_of(code),
                    "name": item.name,
                    "list_date": item.list_date,
                    "delist_date": item.delist_date,
                }
                new_codes.append(code)
        else:
            old_delist = existing_stocks[code].get("delist_date")
            if not old_delist and item.delist_date:
                delist_updates.append((item.delist_date, code))
                existing_stocks[code]["delist_date"] = item.delist_date
    log(f"New stocks: {len(new_codes)} {new_codes[:10]}; newly delisted: {len(delist_updates)}")

    # Step 7 (early so we know which codes had bonus/transfer/rights for total_mv): Corporate actions
    log(f"Fetching corporate actions ({target_start} .. {target_end}) …")
    all_codes = set(existing_stocks.keys())
    div_rows = fetch_dividends_em(all_codes, target_start, target_end)
    rights_rows = fetch_rights_em(all_codes, target_start, target_end)
    ca_rows = div_rows + rights_rows
    for r in ca_rows:
        stg.execute(
            "INSERT OR IGNORE INTO corporate_action VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                action_key_of(r),
                r["code"],
                r["ex_date"],
                r.get("record_date"),
                r.get("pay_date"),
                r["cash_per_10"],
                r["bonus_per_10"],
                r["transfer_per_10"],
                r["rights_per_10"],
                r.get("rights_price"),
                r.get("plan_progress"),
                r["source"],
                r.get("source_note"),
            ),
        )
    log(f"Corporate actions fetched: {len(ca_rows)} (div/bonus={len(div_rows)}, rights={len(rights_rows)})")

    # Share capital lookup for total_mv
    cap_map = latest_shares_from_capital_db(Path(args.capital_db), target_end)
    snap_map = load_prev_snapshots(local_path, args.turso, base_max)
    refresh_cap_codes = set(new_codes) | {
        r["code"]
        for r in ca_rows
        if (r["bonus_per_10"] > 0 or r["transfer_per_10"] > 0 or r["rights_per_10"] > 0)
    }
    fresh_shares: dict[str, list[tuple[str, float]]] = {}
    if refresh_cap_codes:
        log(f"Fetching fresh share capital for {len(refresh_cap_codes)} new/split stocks …")
        for code in sorted(refresh_cap_codes):
            mkt = existing_stocks[code]["market"]
            raw = fetch_share_capital_one(code, mkt, with_em=False)
            ser, _src = series_for(raw)
            if ser:
                fresh_shares[code] = [(d, sh) for d, sh, _s, _r in ser]

    def shares_on(code: str, d: str) -> float | None:
        if code in fresh_shares:
            val = None
            for cd, sh in fresh_shares[code]:
                if cd <= d:
                    val = sh
                else:
                    break
            if val:
                return val
        if code in cap_map:
            return cap_map[code]
        snap = snap_map.get(code)
        return snap[1] if snap else None

    # Step 4d: Individual stocks
    active_stocks = [
        code
        for code, info in existing_stocks.items()
        if (info.get("list_date") or "9999-12-31") <= target_end
        and (not info.get("delist_date") or info["delist_date"] > target_start)
    ]
    log(f"Fetching daily bars for {len(active_stocks)} active stocks ({lookback} .. {target_end}) …")
    done_stocks = 0
    failed_stocks: list[str] = []

    def _fetch_one_stock(code: str) -> tuple[str, list[Bar] | None]:
        for attempt in range(3):
            try:
                return code, fetch_sina_stock(code, lookback, target_end)
            except Exception:  # noqa: BLE001
                time.sleep(0.8 * (attempt + 1))
        return code, None

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = {pool.submit(_fetch_one_stock, code): code for code in active_stocks}
        for fut in as_completed(futs):
            code, bars = fut.result()
            done_stocks += 1
            if bars is None:
                failed_stocks.append(code)
                continue
            prev_close = snap_map.get(code, (None, None))[0]
            for b in bars:
                if b.trade_date <= base_max:
                    prev_close = b.close
                    continue
                if b.trade_date > target_end:
                    break
                pct = ((b.close - prev_close) / prev_close) if (prev_close and prev_close > 0) else None
                sh = shares_on(code, b.trade_date)
                mv = round(b.close * sh) if (sh and b.close > 0) else None
                stg.execute(
                    "INSERT OR IGNORE INTO stock_daily VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        b.trade_date,
                        code,
                        b.open,
                        b.high,
                        b.low,
                        b.close,
                        b.volume,
                        b.amount,
                        b.turnover,
                        prev_close,
                        pct,
                        mv,
                    ),
                )
                prev_close = b.close
            if done_stocks % 500 == 0:
                stg.commit()
                log(f"  stocks progress: {done_stocks}/{len(active_stocks)} (failed={len(failed_stocks)})")

    # Step 6: Compute day_stats per new trading day
    for d in new_dates:
        listed = sum(
            1
            for info in existing_stocks.values()
            if (info.get("list_date") or "9999-12-31") <= d
            and (not info.get("delist_date") or info["delist_date"] > d)
        )
        rows = stg.execute("SELECT pct FROM stock_daily WHERE trade_date = ?", (d,)).fetchall()
        traded = len(rows)
        up = sum(1 for (p,) in rows if p is not None and p > 1e-12)
        down = sum(1 for (p,) in rows if p is not None and p < -1e-12)
        flat = traded - up - down
        stg.execute("INSERT OR REPLACE INTO day_stats VALUES (?,?,?,?,?,?)", (d, listed, traded, up, down, flat))
    stg.commit()

    # Step 8: Verification checks before applying anywhere
    log("=== Staging Verification (Step 8) ===")
    for d in new_dates:
        n_day = stg.execute("SELECT COUNT(*) FROM stock_daily WHERE trade_date = ?", (d,)).fetchone()[0]
        ds = stg.execute("SELECT listed, traded, up, down, flat FROM day_stats WHERE trade_date = ?", (d,)).fetchone()
        log(f"  {d}: stock_daily={n_day}, day_stats={ds}")
    for code, tbl in [("600519", "stock_daily"), ("sh000001", "index_daily"), ("csiH00300", "index_daily")]:
        row = stg.execute(
            f"SELECT trade_date, close FROM {tbl} WHERE code = ? ORDER BY trade_date DESC LIMIT 1", (code,)
        ).fetchone()
        log(f"  spot-check {code}: {row}")
    if failed_stocks:
        log(f"  WARN failed stocks ({len(failed_stocks)}): {failed_stocks[:20]}")

    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")

    # Apply to local SQLite (INSERT OR IGNORE)
    if local_path:
        log(f"Applying staged rows to local DB {local_path} …")
        loc = sqlite3.connect(local_path)
        loc.execute(f"ATTACH DATABASE '{staging_path}' AS stg")
        loc.executescript(
            """
            INSERT OR IGNORE INTO trading_day SELECT * FROM stg.trading_day;
            INSERT OR IGNORE INTO stock(code, market, name, list_date, delist_date, sw_code, sw_name, list_date_source)
              SELECT code, market, name, list_date, delist_date, sw_code, sw_name, list_date_source FROM stg.new_stock;
            INSERT OR IGNORE INTO stock_name SELECT * FROM stg.stock_name;
            INSERT OR IGNORE INTO index_daily SELECT * FROM stg.index_daily;
            INSERT OR IGNORE INTO industry_daily SELECT * FROM stg.industry_daily;
            INSERT OR IGNORE INTO sw_sub_industry_daily SELECT * FROM stg.sw_sub_industry_daily;
            INSERT OR IGNORE INTO stock_daily SELECT * FROM stg.stock_daily;
            INSERT OR IGNORE INTO corporate_action SELECT * FROM stg.corporate_action;
            INSERT OR REPLACE INTO day_stats SELECT * FROM stg.day_stats;
            """
        )
        for end_d, code in sw_end_updates:
            loc.execute("UPDATE sw_sub_industry_info SET end_date = ? WHERE code = ? AND end_date < ?", (end_d, code, end_d))
        for delist_d, code in delist_updates:
            loc.execute("UPDATE stock SET delist_date = ? WHERE code = ? AND delist_date IS NULL", (delist_d, code))
        bar_count = loc.execute("SELECT COUNT(*) FROM stock_daily").fetchone()[0]
        stock_count = loc.execute("SELECT COUNT(*) FROM stock").fetchone()[0]
        for k, v in {
            "price_max": target_end,
            "as_of_download": target_end,
            "stock_bar_count": str(bar_count),
            "stock_count": str(stock_count),
            "incremental_updated_at": now_iso,
            "akshare_version": ak.__version__,
        }.items():
            loc.execute("INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (k, v))
        loc.commit()
        loc.execute("DETACH DATABASE stg")
        loc.close()
        log("Local DB updated.")

    # Step 9 & 10: Upload incrementally to Turso (INSERT OR IGNORE) and re-verify
    if args.turso:
        log("Building incremental Turso write statements (INSERT OR IGNORE only) …")
        stmts: list[dict] = []
        for (d,) in stg.execute("SELECT trade_date FROM trading_day"):
            stmts.append({"sql": "INSERT OR IGNORE INTO trading_day(trade_date) VALUES (?)", "args": [d]})
        for r in stg.execute("SELECT code, market, name, list_date, delist_date, sw_code, sw_name, list_date_source FROM new_stock"):
            stmts.append({
                "sql": "INSERT OR IGNORE INTO stock(code, market, name, list_date, delist_date, sw_code, sw_name, list_date_source) VALUES (?,?,?,?,?,?,?,?)",
                "args": list(r),
            })
        for delist_d, code in delist_updates:
            stmts.append({"sql": "UPDATE stock SET delist_date = ? WHERE code = ? AND delist_date IS NULL", "args": [delist_d, code]})
        for r in stg.execute("SELECT code, name, start_date, end_date, is_pit, source_note FROM stock_name"):
            stmts.append({"sql": "INSERT OR IGNORE INTO stock_name VALUES (?,?,?,?,?,?)", "args": list(r)})
        for tbl in ("index_daily", "industry_daily", "sw_sub_industry_daily"):
            for r in stg.execute(f"SELECT code, trade_date, open, high, low, close, volume, amount FROM {tbl}"):
                stmts.append({"sql": f"INSERT OR IGNORE INTO {tbl} VALUES (?,?,?,?,?,?,?,?)", "args": list(r)})
        for end_d, code in sw_end_updates:
            stmts.append({
                "sql": "UPDATE sw_sub_industry_info SET end_date = ? WHERE code = ? AND end_date < ?",
                "args": [end_d, code, end_d],
            })
        for r in stg.execute("SELECT trade_date, code, open, high, low, close, volume, amount, turnover, prev_close, pct, total_mv FROM stock_daily"):
            stmts.append({"sql": "INSERT OR IGNORE INTO stock_daily VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", "args": list(r)})
        for r in stg.execute("SELECT action_key, code, ex_date, record_date, pay_date, cash_per_10, bonus_per_10, transfer_per_10, rights_per_10, rights_price, plan_progress, source, source_note FROM corporate_action"):
            stmts.append({"sql": "INSERT OR IGNORE INTO corporate_action VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", "args": list(r)})
        for r in stg.execute("SELECT trade_date, listed, traded, up, down, flat FROM day_stats"):
            stmts.append({
                "sql": "INSERT INTO day_stats VALUES (?,?,?,?,?,?) ON CONFLICT(trade_date) DO UPDATE SET listed=excluded.listed, traded=excluded.traded, up=excluded.up, down=excluded.down, flat=excluded.flat",
                "args": list(r),
            })
        result = turso_exec(stmts, batch_size=150)
        log(f"Turso data upload complete: {result}")

        # Update meta on Turso using exact live counts
        post_counts = turso_queries({
            "bars": "SELECT COUNT(*) AS n FROM stock_daily",
            "stocks": "SELECT COUNT(*) AS n FROM stock",
        })
        meta_stmts = [
            {
                "sql": "INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                "args": [k, v],
            }
            for k, v in {
                "price_max": target_end,
                "as_of_download": target_end,
                "stock_bar_count": str(post_counts["bars"][0]["n"]),
                "stock_count": str(post_counts["stocks"][0]["n"]),
                "incremental_updated_at": now_iso,
                "akshare_version": ak.__version__,
            }.items()
        ]
        turso_exec(meta_stmts, batch_size=20)
        post = summary_dates(turso_queries(AUDIT_QUERIES))
        log(f"=== Post-Upload Turso Verification (Step 10) ===\n  {json.dumps(post, ensure_ascii=False)}")

    stg.close()


def main() -> None:
    ap = argparse.ArgumentParser(description="Incremental market-data updater (AGENTS.md 12-step pipeline).")
    ap.add_argument("--local", default="", help="Optional path to local data/online.sqlite")
    ap.add_argument("--turso", action="store_true", help="Read/write Turso hangqing-time-machine via env or .env.turso")
    ap.add_argument("--end", default="", help="Optional inclusive end date YYYY-MM-DD (default: today)")
    ap.add_argument("--dry-run", action="store_true", help="Inspect dates and print gap without fetching/writing")
    ap.add_argument("--no-backup", action="store_true", help="Skip local SQLite backup before writing")
    ap.add_argument("--all-sw", action="store_true", help="Also refetch discontinued Shenwan L2/L3 codes")
    ap.add_argument("--capital-db", default=str(ROOT / "data" / "market-cap" / "share_capital.sqlite"))
    ap.add_argument("--staging", default=str(LOG_DIR / "staging.sqlite"))
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()
    run_update(args)


if __name__ == "__main__":
    main()
