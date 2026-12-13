#!/usr/bin/env python3
"""Fetch point-in-time A-share quarterly net profit (归母净利润) & compute PE(TTM) basis.

Sources:
  1. Primary (~5,580 listed A-shares across SSE/SZSE/ChiNext/STAR/BSE):
     EastMoney `RPT_LICO_FN_CPD` filtered to `SECURITY_TYPE_CODE="058001001"` (A股),
     reading original `NOTICE_DATE` (NOT `UPDATE_DATE`) and `PARENT_NETPROFIT` (yuan).
  2. Fallback (delisted A-shares & any stock absent from EastMoney):
     Sina Finance `ak.stock_financial_report_sina(symbol=..., indicator="利润表")`.

Strict point-in-time TTM computation:
  For each stock, reports are processed in chronological `(announce_date, report_date)` order.
  At each `announce_date`, only reports with `announce_date <= current_announce_date` are visible:
    - Q4 (`YYYY-12-31`): `ttm_net_profit = YTD(Y, 4)`
    - Q1/Q2/Q3: `ttm_net_profit = YTD(Y, Q) + YTD(Y-1, 4) - YTD(Y-1, Q)`
      (emitted ONLY when both `(Y-1, 4)` and `(Y-1, Q)` have already been announced;
       otherwise the prior valid TTM / annual row remains active until all terms are public).

Outputs:
  - Cached raw quarterly JSON under `data-logs/pe/quarters/YYYY-MM-DD.json`
  - Cached Sina delisted JSON under `data-logs/pe/sina/<code>.json`
  - Local SQLite DB `data/pe/earnings.sqlite` (`stock_earnings` WITHOUT ROWID)

Usage:
  python scripts/fetch_earnings.py --turso-universe
  python scripts/fetch_earnings.py --turso-universe --upload-turso
"""
from __future__ import annotations

import argparse
import json
import math
import sqlite3
import subprocess
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import akshare as ak  # noqa: E402
import requests  # noqa: E402
from sources import as_iso, norm_code, sina_symbol  # noqa: E402

TURSO_HELPER = ROOT / "scripts" / "turso_batch_exec.mjs"
RAW_Q_DIR = ROOT / "data-logs" / "pe" / "quarters"
RAW_PUB_DIR = ROOT / "data-logs" / "pe" / "publish_dates"
RAW_SINA_DIR = ROOT / "data-logs" / "pe" / "sina"
DEFAULT_OUT = ROOT / "data" / "pe" / "earnings.sqlite"
EM_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get"

EARNINGS_SCHEMA = """
CREATE TABLE IF NOT EXISTS stock_earnings (
  code              TEXT NOT NULL,
  announce_date     TEXT NOT NULL,
  report_date       TEXT NOT NULL,
  net_profit_parent REAL NOT NULL,
  ttm_net_profit    REAL NOT NULL,
  source            TEXT NOT NULL,
  PRIMARY KEY (code, announce_date, report_date)
) WITHOUT ROWID;
"""


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def turso_query(sql: str) -> list[dict]:
    res = subprocess.run(
        ["node", str(TURSO_HELPER), "--query", sql],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip())
    return json.loads(res.stdout.strip().splitlines()[-1])


def turso_exec(statements: list[dict], batch_size: int = 250) -> dict:
    tmp = ROOT / "data-logs" / "pe" / "_tmp_earnings_exec.jsonl"
    tmp.parent.mkdir(parents=True, exist_ok=True)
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
        raise RuntimeError(res.stderr.strip())
    return json.loads(res.stdout.strip().splitlines()[-1])


def report_quarters(start_year: int = 2004, end_iso: str = "2026-09-30") -> list[str]:
    out: list[str] = []
    for y in range(start_year, int(end_iso[:4]) + 1):
        for mmdd in ("03-31", "06-30", "09-30", "12-31"):
            d = f"{y}-{mmdd}"
            if d <= end_iso:
                out.append(d)
    return out


def statutory_deadline(report_date: str) -> str:
    y = int(report_date[:4])
    mmdd = report_date[5:10]
    if mmdd == "03-31":
        return f"{y}-04-30"
    if mmdd == "06-30":
        return f"{y}-08-31"
    if mmdd == "09-30":
        return f"{y}-10-31"
    return f"{y + 1}-04-30"


def parse_quarter(report_date: str) -> tuple[int, int] | None:
    if len(report_date) < 10:
        return None
    y = int(report_date[:4])
    mmdd = report_date[5:10]
    qmap = {"03-31": 1, "06-30": 2, "09-30": 3, "12-31": 4}
    q = qmap.get(mmdd)
    return (y, q) if q else None


def to_float(val: object) -> float | None:
    if val is None:
        return None
    try:
        num = float(val)  # type: ignore[arg-type]
        return num if math.isfinite(num) else None
    except (TypeError, ValueError):
        return None


def fetch_em_quarter(report_date: str, session: requests.Session) -> list[dict]:
    cache_path = RAW_Q_DIR / f"{report_date}.json"
    if cache_path.exists():
        return json.loads(cache_path.read_text(encoding="utf-8"))

    rows: list[dict] = []
    page = 1
    total_pages = 1
    while page <= total_pages:
        params = {
            "sortColumns": "SECURITY_CODE",
            "sortTypes": "1",
            "pageSize": "500",
            "pageNumber": str(page),
            "reportName": "RPT_LICO_FN_CPD",
            "columns": "SECURITY_CODE,REPORTDATE,NOTICE_DATE,UPDATE_DATE,PARENT_NETPROFIT",
            "filter": f"(REPORTDATE='{report_date}')(SECURITY_TYPE_CODE=\"058001001\")",
        }
        data = None
        for attempt in range(4):
            try:
                r = session.get(EM_URL, params=params, timeout=20)
                r.raise_for_status()
                j = r.json()
                data = j.get("result")
                break
            except Exception as exc:  # noqa: BLE001
                time.sleep(1.2 * (attempt + 1))
                if attempt == 3:
                    raise RuntimeError(f"EM quarter {report_date} p{page} failed: {exc}") from exc
        if not data or not data.get("data"):
            break
        total_pages = int(data.get("pages") or 1)
        for item in data["data"]:
            code = norm_code(item.get("SECURITY_CODE"))
            profit = to_float(item.get("PARENT_NETPROFIT"))
            if not code or profit is None:
                continue
            notice = as_iso(item.get("NOTICE_DATE"))
            upd = as_iso(item.get("UPDATE_DATE"))
            rows.append({
                "code": code,
                "report_date": report_date,
                "notice_date": notice,
                "update_date": upd,
                "profit": profit,
            })
        page += 1

    RAW_Q_DIR.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    return rows


def fetch_em_publish_dates(report_date: str, session: requests.Session) -> dict[str, str]:
    """Fetch official ACTUAL_PUBLISH_DATE from EastMoney RPT_PUBLIC_BS_APPOIN (immune to restatement overwrites)."""
    cache_path = RAW_PUB_DIR / f"{report_date}.json"
    if cache_path.exists():
        return json.loads(cache_path.read_text(encoding="utf-8"))

    out: dict[str, str] = {}
    page = 1
    total_pages = 1
    while page <= total_pages:
        params = {
            "sortColumns": "SECURITY_CODE",
            "sortTypes": "1",
            "pageSize": "500",
            "pageNumber": str(page),
            "reportName": "RPT_PUBLIC_BS_APPOIN",
            "columns": "SECURITY_CODE,ACTUAL_PUBLISH_DATE",
            "filter": f"(REPORT_DATE='{report_date}')(SECURITY_TYPE_CODE=\"058001001\")",
        }
        data = None
        for attempt in range(4):
            try:
                r = session.get(EM_URL, params=params, timeout=20)
                r.raise_for_status()
                data = r.json().get("result")
                break
            except Exception as exc:  # noqa: BLE001
                time.sleep(1.0 * (attempt + 1))
                if attempt == 3:
                    raise RuntimeError(f"BS_APPOIN {report_date} p{page} failed: {exc}") from exc
        if not data or not data.get("data"):
            break
        total_pages = int(data.get("pages") or 1)
        for item in data["data"]:
            code = norm_code(item.get("SECURITY_CODE"))
            pub = as_iso(item.get("ACTUAL_PUBLISH_DATE"))
            if code and pub and pub >= report_date:
                out[code] = pub
        page += 1

    RAW_PUB_DIR.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


def fetch_sina_one(code: str) -> list[dict]:
    cache_path = RAW_SINA_DIR / f"{code}.json"
    if cache_path.exists():
        return json.loads(cache_path.read_text(encoding="utf-8"))

    rows: list[dict] = []
    sym = sina_symbol(code)
    for attempt in range(3):
        try:
            df = ak.stock_financial_report_sina(symbol=sym, indicator="利润表")
            if df is not None and len(df):
                profit_col = next((c for c in df.columns if "归属于母公司" in c and "净利润" in c), None)
                if profit_col:
                    for rec in df.to_dict(orient="records"):
                        rd = as_iso(rec.get("报告日"))
                        if not rd or rd < "2003-12-31":
                            continue
                        if parse_quarter(rd) is None:
                            continue
                        profit = to_float(rec.get(profit_col))
                        if profit is None:
                            continue
                        ann = as_iso(rec.get("公告日期"))
                        rows.append({
                            "code": code,
                            "report_date": rd,
                            "notice_date": ann,
                            "profit": profit,
                        })
            break
        except Exception:  # noqa: BLE001
            time.sleep(0.8 * (attempt + 1))

    RAW_SINA_DIR.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    return rows


def resolve_announce_date(
    report_date: str,
    raw_notice: str | None,
    list_date: str | None,
    official_pub: str | None = None,
) -> tuple[str, str]:
    """Return (announce_date, date_origin).

    Priority:
      1. Official RPT_PUBLIC_BS_APPOIN.ACTUAL_PUBLISH_DATE (exact periodic filing date, immune to restatements).
      2. Raw NOTICE_DATE when >= report_date and (for already-listed stocks) within 185 days of report_date
         (pre-IPO prospectus reports naturally have notice_date near IPO date and are kept verbatim).
      3. Conservative statutory filing deadline (Y-04-30 / Y-08-31 / Y-10-31 / (Y+1)-04-30) when raw_notice
         was missing or overwritten by next year's comparative restatement (>185d after period end for listed stocks).
    """
    if official_pub and official_pub >= report_date:
        return official_pub, "bs_appoin"
    deadline = statutory_deadline(report_date)
    if not raw_notice or raw_notice < report_date:
        return deadline, "deadline"
    if list_date and report_date >= list_date:
        days_after = (date.fromisoformat(raw_notice) - date.fromisoformat(report_date)).days
        if days_after > 185:
            return deadline, "deadline"
    return raw_notice, "notice"


def compute_pit_ttm(
    code: str,
    raw_records: list[tuple[str, str, float, str]],
) -> list[tuple[str, str, str, float, float, str]]:
    """Compute strict point-in-time TTM rows for one stock.

    raw_records: [(announce_date, report_date, net_profit_parent, source)]
    Returns [(code, announce_date, report_date, net_profit_parent, ttm_net_profit, source)]
    """
    # Deduplicate same report_date (keep earliest announce_date)
    by_rd: dict[str, tuple[str, float, str]] = {}
    for ann, rd, profit, src in raw_records:
        prev = by_rd.get(rd)
        if prev is None or ann < prev[0]:
            by_rd[rd] = (ann, profit, src)

    # Group by announce_date so simultaneous releases (e.g. annual + Q1 on same day) are visible together
    by_ann: dict[str, list[tuple[str, float, str]]] = defaultdict(list)
    for rd, (ann, profit, src) in by_rd.items():
        by_ann[ann].append((rd, profit, src))

    known: dict[tuple[int, int], float] = {}
    known_src: dict[tuple[int, int], str] = {}
    last_emitted_rd: str | None = None
    out: list[tuple[str, str, str, float, float, str]] = []

    for ann in sorted(by_ann.keys()):
        for rd, profit, src in by_ann[ann]:
            pq = parse_quarter(rd)
            if pq is not None:
                known[pq] = profit
                known_src[pq] = src

        # Pick the newest report_date known as of `ann` for which exact TTM is computable
        candidates = sorted(known.keys(), reverse=True)
        chosen: tuple[int, int, float, str] | None = None
        for y, q in candidates:
            rd = f"{y:04d}-" + {1: "03-31", 2: "06-30", 3: "09-30", 4: "12-31"}[q]
            if q == 4:
                chosen = (y, q, known[(y, 4)], rd)
                break
            if (y - 1, 4) in known and (y - 1, q) in known:
                ttm = known[(y, q)] + known[(y - 1, 4)] - known[(y - 1, q)]
                chosen = (y, q, ttm, rd)
                break
        if chosen is None:
            continue
        y, q, ttm, rd = chosen
        # Skip emitting duplicate if newer announce_date was just an old restated report that didn't advance rd
        if last_emitted_rd is not None and rd <= last_emitted_rd:
            continue
        out.append((code, ann, rd, round(known[(y, q)], 2), round(ttm, 2), known_src[(y, q)]))
        last_emitted_rd = rd

    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--local-market", default="", help="Read stock universe from local SQLite")
    ap.add_argument("--turso-universe", action="store_true", help="Read stock universe from Turso")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--start-year", type=int, default=2004)
    ap.add_argument("--end-quarter", default="2026-09-30")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--skip-sina", action="store_true")
    ap.add_argument("--upload-turso", action="store_true")
    args = ap.parse_args()

    if args.local_market:
        conn = sqlite3.connect(args.local_market)
        conn.row_factory = sqlite3.Row
        stock_rows = [dict(r) for r in conn.execute("SELECT code, name, list_date, delist_date FROM stock ORDER BY code")]
        conn.close()
    elif args.turso_universe:
        stock_rows = turso_query("SELECT code, name, list_date, delist_date FROM stock ORDER BY code")
    else:
        raise SystemExit("Pass --local-market <path> or --turso-universe")

    stocks = {str(r["code"]): r for r in stock_rows}
    log(f"Universe loaded: {len(stocks)} stocks")

    # 1) Fetch EastMoney official ACTUAL_PUBLISH_DATE calendar + quarterly filings (2004Q1..2026Q3)
    quarters = report_quarters(args.start_year, args.end_quarter)
    log(f"Fetching {len(quarters)} official publish-date calendars (RPT_PUBLIC_BS_APPOIN) …")
    pub_by_q: dict[str, dict[str, str]] = {}

    def _job_pub(q: str) -> tuple[str, dict[str, str]]:
        sess = requests.Session()
        return q, fetch_em_publish_dates(q, sess)

    done_p = 0
    with ThreadPoolExecutor(max_workers=min(4, args.workers)) as pool:
        futs = {pool.submit(_job_pub, q): q for q in quarters}
        for fut in as_completed(futs):
            q, pmap = fut.result()
            pub_by_q[q] = pmap
            done_p += 1
            if done_p % 20 == 0 or done_p == len(quarters):
                log(f"  BS_APPOIN calendars {done_p}/{len(quarters)}")

    log(f"Loading/fetching {len(quarters)} EastMoney quarters ({quarters[0]} .. {quarters[-1]}) …")
    per_stock: dict[str, list[tuple[str, str, float, str]]] = defaultdict(list)
    date_origins: dict[str, int] = defaultdict(int)
    em_total_rows = 0

    def _job_q(q: str) -> tuple[str, list[dict]]:
        sess = requests.Session()
        return q, fetch_em_quarter(q, sess)

    done_q = 0
    with ThreadPoolExecutor(max_workers=min(4, args.workers)) as pool:
        futs = {pool.submit(_job_q, q): q for q in quarters}
        for fut in as_completed(futs):
            q, qrows = fut.result()
            done_q += 1
            pmap = pub_by_q.get(q, {})
            for r in qrows:
                code = r["code"]
                if code not in stocks:
                    continue
                ann, origin = resolve_announce_date(q, r.get("notice_date"), stocks[code].get("list_date"), pmap.get(code))
                date_origins[f"em:{origin}"] += 1
                per_stock[code].append((ann, q, float(r["profit"]), "eastmoney_yjbb"))
                em_total_rows += 1
            if done_q % 15 == 0 or done_q == len(quarters):
                log(f"  EM quarters {done_q}/{len(quarters)} (rows={em_total_rows}, stocks={len(per_stock)})")

    # 2) Fallback Sina for missing stocks (primarily the 314 delisted A-shares)
    missing_codes = sorted(set(stocks.keys()) - set(per_stock.keys()))
    log(f"Stocks missing in EastMoney (delisted/other): {len(missing_codes)}")
    sina_filled = 0
    sina_rows = 0
    if missing_codes and not args.skip_sina:
        log(f"Fetching Sina 利润表 fallback for {len(missing_codes)} stocks …")
        done_s = 0
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futs = {pool.submit(fetch_sina_one, c): c for c in missing_codes}
            for fut in as_completed(futs):
                code = futs[fut]
                srows = fut.result()
                done_s += 1
                if srows:
                    sina_filled += 1
                    for r in srows:
                        rd = r["report_date"]
                        ann, origin = resolve_announce_date(
                            rd, r.get("notice_date"), stocks[code].get("list_date"), pub_by_q.get(rd, {}).get(code)
                        )
                        date_origins[f"sina:{origin}"] += 1
                        per_stock[code].append((ann, rd, float(r["profit"]), "sina_income"))
                        sina_rows += 1
                if done_s % 50 == 0 or done_s == len(missing_codes):
                    log(f"  Sina fallback {done_s}/{len(missing_codes)} (filled={sina_filled}, rows={sina_rows})")

    # 3) Compute strict point-in-time TTM & write SQLite
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists():
        out_path.unlink()
    db = sqlite3.connect(out_path)
    db.executescript(EARNINGS_SCHEMA)

    all_ttm_rows: list[tuple[str, str, str, float, float, str]] = []
    stocks_with_ttm = 0
    for code in sorted(stocks.keys()):
        recs = per_stock.get(code)
        if not recs:
            continue
        ttm_rows = compute_pit_ttm(code, recs)
        if ttm_rows:
            stocks_with_ttm += 1
            all_ttm_rows.extend(ttm_rows)

    db.executemany(
        "INSERT OR REPLACE INTO stock_earnings VALUES (?,?,?,?,?,?)",
        all_ttm_rows,
    )
    db.commit()
    db.execute("VACUUM")
    db.close()

    size_mb = out_path.stat().st_size / (1024 * 1024)
    summary = {
        "universe_stocks": len(stocks),
        "stocks_with_raw_earnings": len(per_stock),
        "stocks_with_ttm": stocks_with_ttm,
        "em_raw_rows": em_total_rows,
        "sina_filled_stocks": sina_filled,
        "sina_raw_rows": sina_rows,
        "date_origins": dict(sorted(date_origins.items())),
        "ttm_rows": len(all_ttm_rows),
        "sqlite_size_mb": round(size_mb, 2),
    }
    report_path = ROOT / "data-logs" / "pe" / "build-summary.json"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"Build complete: {json.dumps(summary, ensure_ascii=False)}")

    if args.upload_turso:
        log("Creating stock_earnings table on Turso & uploading rows …")
        turso_exec([{"sql": EARNINGS_SCHEMA.strip(), "args": []}], batch_size=1)
        stmts = [
            {
                "sql": (
                    "INSERT INTO stock_earnings (code, announce_date, report_date, net_profit_parent, ttm_net_profit, source) "
                    "VALUES (?,?,?,?,?,?) "
                    "ON CONFLICT(code, announce_date, report_date) DO UPDATE SET "
                    "net_profit_parent=excluded.net_profit_parent, ttm_net_profit=excluded.ttm_net_profit, source=excluded.source"
                ),
                "args": list(row),
            }
            for row in all_ttm_rows
        ]
        # Upload in chunks of 50,000 statements per node invocation to keep JSONL small
        total_affected = 0
        chunk_size = 50_000
        for i in range(0, len(stmts), chunk_size):
            res = turso_exec(stmts[i : i + chunk_size], batch_size=250)
            total_affected += res["rowsAffected"]
            log(f"  Turso upload {min(i + chunk_size, len(stmts))}/{len(stmts)} (affected={total_affected})")
        turso_exec(
            [
                {
                    "sql": "INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    "args": [k, v],
                }
                for k, v in {
                    "pe_ttm_source": "东方财富业绩报表(RPT_LICO_FN_CPD，取原始NOTICE_DATE与归母净利润)；退市股补充新浪财经利润表",
                    "pe_ttm_rows": str(len(all_ttm_rows)),
                    "pe_ttm_built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                }.items()
            ],
            batch_size=10,
        )
        log("Turso stock_earnings upload & meta update finished.")


if __name__ == "__main__":
    main()
