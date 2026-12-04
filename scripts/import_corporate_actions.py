#!/usr/bin/env python3
"""Import A-share 分红送配 and CSI 300 total-return (H00300) into the online DB.

Writes/updates:
  - corporate_action
  - index_info / index_daily for code csiH00300 (沪深300全收益)

Does NOT rewrite stock_daily. Safe to re-run (upserts).

Sources:
  - 分红送配: East Money via ak.stock_fhps_em (by report quarter) + ak.stock_pg_em (配股)
  - Spot-check helpers may also call stock_fhps_detail_em / stock_dividend_cninfo
  - H00300: CSIndex official perf API (indexCode=H00300)
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
import time
from datetime import date, datetime
from pathlib import Path

import pandas as pd
import requests

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DB = ROOT / "data" / "online.sqlite"
LOG_DIR = ROOT / "data-logs" / "corporate"
TRACE_PATH = LOG_DIR / "source-trace.json"

CA_SCHEMA = """
CREATE TABLE IF NOT EXISTS corporate_action (
  code TEXT NOT NULL,
  ex_date TEXT NOT NULL,
  record_date TEXT,
  pay_date TEXT,
  cash_per_10 REAL NOT NULL DEFAULT 0,
  bonus_per_10 REAL NOT NULL DEFAULT 0,
  transfer_per_10 REAL NOT NULL DEFAULT 0,
  rights_per_10 REAL NOT NULL DEFAULT 0,
  rights_price REAL,
  plan_progress TEXT,
  source TEXT NOT NULL,
  source_note TEXT,
  PRIMARY KEY (code, ex_date, cash_per_10, bonus_per_10, transfer_per_10, rights_per_10, ifnull(rights_price, -1))
);
CREATE INDEX IF NOT EXISTS idx_ca_code_ex ON corporate_action(code, ex_date);
CREATE INDEX IF NOT EXISTS idx_ca_ex ON corporate_action(ex_date);
"""

# SQLite PRIMARY KEY can't use ifnull expression easily in all versions — use plain unique index instead.
CA_SCHEMA_SAFE = """
CREATE TABLE IF NOT EXISTS corporate_action (
  action_key TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  ex_date TEXT NOT NULL,
  record_date TEXT,
  pay_date TEXT,
  cash_per_10 REAL NOT NULL DEFAULT 0,
  bonus_per_10 REAL NOT NULL DEFAULT 0,
  transfer_per_10 REAL NOT NULL DEFAULT 0,
  rights_per_10 REAL NOT NULL DEFAULT 0,
  rights_price REAL,
  plan_progress TEXT,
  source TEXT NOT NULL,
  source_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_ca_code_ex ON corporate_action(code, ex_date);
CREATE INDEX IF NOT EXISTS idx_ca_ex ON corporate_action(ex_date);
"""


def log(msg: str) -> None:
    print(msg, flush=True)


def norm_date(value) -> str | None:
    if value is None:
        return None
    if type(value).__name__ == "NaTType" or value is getattr(pd, "NaT", object()):
        return None
    if isinstance(value, pd.Timestamp):
        try:
            return f"{int(value.year):04d}-{int(value.month):02d}-{int(value.day):02d}"
        except Exception:
            return None
    if isinstance(value, datetime):
        try:
            return f"{value.year:04d}-{value.month:02d}-{value.day:02d}"
        except Exception:
            return None
    if isinstance(value, date):
        try:
            return f"{value.year:04d}-{value.month:02d}-{value.day:02d}"
        except Exception:
            return None
    text = str(value).strip()
    if not text or text.lower() in {"nan", "none", "nat", "-", "--"}:
        return None
    text = text.replace("/", "-")
    if re.fullmatch(r"\d{8}", text):
        return f"{text[:4]}-{text[4:6]}-{text[6:8]}"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return text
    try:
        ts = pd.to_datetime(text, errors="coerce")
        if type(ts).__name__ == "NaTType" or str(ts) == "NaT":
            return None
        return f"{int(ts.year):04d}-{int(ts.month):02d}-{int(ts.day):02d}"
    except Exception:
        return None


def to_float(value, default: float = 0.0) -> float:
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return default
    try:
        return float(value)
    except Exception:
        return default


def parse_rights_ratio(text) -> float:
    """'10配3.0' / '10配3' / 0.3 -> per-10 shares number (3.0)."""
    if text is None or (isinstance(text, float) and pd.isna(text)):
        return 0.0
    if isinstance(text, (int, float)):
        v = float(text)
        # Heuristic: values < 1 are already per-share ratios
        return v * 10 if 0 < v < 1 else v
    s = str(text).strip()
    m = re.search(r"配\s*([0-9.]+)", s)
    if m:
        return float(m.group(1))
    m = re.search(r"([0-9.]+)", s)
    return float(m.group(1)) if m else 0.0


def quarter_ends(start: str, end: str) -> list[str]:
    """Inclusive quarter-end YYYYMMDD list covering [start, end] report windows."""
    s = datetime.strptime(start, "%Y-%m-%d")
    e = datetime.strptime(end, "%Y-%m-%d")
    out: list[str] = []
    y, qmap = max(2004, s.year - 1), [3, 6, 9, 12]
    while True:
        for m in qmap:
            day = 30 if m in (6, 9) else 31
            if m == 2:
                day = 28
            d = date(y, m, day)
            # use calendar month end
            if m == 3:
                d = date(y, 3, 31)
            elif m == 6:
                d = date(y, 6, 30)
            elif m == 9:
                d = date(y, 9, 30)
            else:
                d = date(y, 12, 31)
            if d < date(s.year - 1, 1, 1):
                continue
            key = d.strftime("%Y%m%d")
            # keep quarters until a bit after end so late filings still appear
            if d > date(e.year + 1, 3, 31):
                return out
            out.append(key)
        y += 1
        if y > e.year + 2:
            return out


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(CA_SCHEMA_SAFE)


def load_stock_codes(conn: sqlite3.Connection) -> set[str]:
    return {row[0] for row in conn.execute("SELECT code FROM stock")}


def action_key_of(r: dict) -> str:
    rp = r.get("rights_price")
    rp_s = "none" if rp is None else f"{float(rp):.6f}"
    return "|".join([
        r["code"], r["ex_date"],
        f"{float(r['cash_per_10']):.6f}",
        f"{float(r['bonus_per_10']):.6f}",
        f"{float(r['transfer_per_10']):.6f}",
        f"{float(r['rights_per_10']):.6f}",
        rp_s,
    ])


def upsert_actions(conn: sqlite3.Connection, rows: list[dict]) -> int:
    if not rows:
        return 0
    sql = """
    INSERT INTO corporate_action(
      action_key, code, ex_date, record_date, pay_date,
      cash_per_10, bonus_per_10, transfer_per_10, rights_per_10, rights_price,
      plan_progress, source, source_note
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(action_key) DO UPDATE SET
      record_date=excluded.record_date,
      pay_date=excluded.pay_date,
      plan_progress=excluded.plan_progress,
      source=excluded.source,
      source_note=excluded.source_note
    """
    n = 0
    for r in rows:
        conn.execute(sql, (
            action_key_of(r),
            r["code"], r["ex_date"], r.get("record_date"), r.get("pay_date"),
            r["cash_per_10"], r["bonus_per_10"], r["transfer_per_10"], r["rights_per_10"],
            r.get("rights_price"), r.get("plan_progress"), r["source"], r.get("source_note"),
        ))
        n += 1
    return n



def fetch_dividends_em(codes: set[str], start: str, end: str) -> list[dict]:
    import akshare as ak

    rows: list[dict] = []
    seen: set[tuple] = set()
    quarters = quarter_ends(start, end)
    log(f"fhps_em quarters: {len(quarters)} from {quarters[0]} to {quarters[-1]}")
    for i, q in enumerate(quarters, 1):
        df = None
        for attempt in range(4):
            try:
                df = ak.stock_fhps_em(date=q)
                break
            except Exception as exc:
                msg = str(exc)
                # East Money returns null pages for quarters with no filings — not worth retrying.
                if "NoneType" in msg or "subscriptable" in msg:
                    df = None
                    break
                wait = 2 ** attempt
                log(f"  fhps_em {q} attempt {attempt+1} failed: {exc}; sleep {wait}s")
                time.sleep(wait)
                df = None
        if df is None or df.empty:
            log(f"  [{i}/{len(quarters)}] {q}: empty")
            continue
        kept = 0
        for _, rec in df.iterrows():
            code = str(rec.get("代码", "")).zfill(6)
            if code not in codes:
                continue
            ex = norm_date(rec.get("除权除息日"))
            if not ex or ex < start or ex > end:
                continue
            progress = str(rec.get("方案进度") or "")
            if progress and ("实施" not in progress) and ("完成" not in progress):
                # keep only implemented plans
                continue
            cash = to_float(rec.get("现金分红-现金分红比例"))
            # EM columns vary slightly across versions
            bonus = to_float(rec.get("送转股份-送股比例", rec.get("送转股份-送转比例")))
            transfer = to_float(rec.get("送转股份-转股比例"))
            # If only 送转总比例 present and components missing, leave components as given
            if cash == 0 and bonus == 0 and transfer == 0:
                total = to_float(rec.get("送转股份-送转总比例"))
                if total == 0:
                    continue
                transfer = total
            key = (code, ex, round(cash, 6), round(bonus, 6), round(transfer, 6), 0.0, None)
            if key in seen:
                continue
            seen.add(key)
            rows.append({
                "code": code,
                "ex_date": ex,
                "record_date": norm_date(rec.get("股权登记日")),
                "pay_date": None,
                "cash_per_10": cash,
                "bonus_per_10": bonus,
                "transfer_per_10": transfer,
                "rights_per_10": 0.0,
                "rights_price": None,
                "plan_progress": progress or None,
                "source": "eastmoney_fhps_em",
                "source_note": f"report_quarter={q}",
            })
            kept += 1
        log(f"  [{i}/{len(quarters)}] {q}: raw={len(df)} kept={kept} total={len(rows)}")
        time.sleep(0.35)
    return rows


def fetch_rights_em(codes: set[str], start: str, end: str) -> list[dict]:
    import akshare as ak

    log("stock_pg_em: downloading all rights issues…")
    df = ak.stock_pg_em()
    rows: list[dict] = []
    for _, rec in df.iterrows():
        code = str(rec.get("股票代码", "")).zfill(6)
        if code not in codes:
            continue
        # 除权日 for 配股 is typically the day after 股权登记日 / around 缴款起始
        record = norm_date(rec.get("股权登记日"))
        pay_start = norm_date(rec.get("缴款起始日期"))
        list_day = norm_date(rec.get("上市日"))
        ex = pay_start or (None)
        if record and pay_start:
            ex = pay_start
        elif record:
            ex = record
        elif list_day:
            ex = list_day
        if not ex or ex < start or ex > end:
            continue
        ratio = parse_rights_ratio(rec.get("配股比例"))
        price = to_float(rec.get("配股价"), default=None)  # type: ignore
        if price is not None and price <= 0:
            price = None
        if ratio <= 0 or price is None:
            continue
        rows.append({
            "code": code,
            "ex_date": ex,
            "record_date": record,
            "pay_date": norm_date(rec.get("缴款截止日期")),
            "cash_per_10": 0.0,
            "bonus_per_10": 0.0,
            "transfer_per_10": 0.0,
            "rights_per_10": ratio,
            "rights_price": price,
            "plan_progress": "配股实施",
            "source": "eastmoney_pg_em",
            "source_note": f"list_date={list_day}",
        })
    log(f"rights kept: {len(rows)} / raw {len(df)}")
    return rows


def import_h00300(conn: sqlite3.Connection, start: str, end: str) -> int:
    start_key = start.replace("-", "")
    end_key = end.replace("-", "")
    url = "https://www.csindex.com.cn/csindex-home/perf/index-perf"
    log(f"H00300 CSIndex {start_key}..{end_key}")
    r = requests.get(url, params={"indexCode": "H00300", "startDate": start_key, "endDate": end_key}, timeout=120)
    r.raise_for_status()
    payload = r.json()
    data = payload.get("data") or []
    if not data:
        raise RuntimeError(f"H00300 empty: {payload}")
    conn.execute(
        "INSERT INTO index_info(code, name, launch_date, sort_order) VALUES(?,?,?,?) "
        "ON CONFLICT(code) DO UPDATE SET name=excluded.name, launch_date=excluded.launch_date",
        ("csiH00300", "沪深300全收益", "2005-04-08", 100),
    )
    n = 0
    for item in data:
        d = norm_date(item.get("tradeDate"))
        close = to_float(item.get("close"), default=None)  # type: ignore
        if not d or close is None or close <= 0:
            continue
        open_ = to_float(item.get("open"), default=close)
        high = to_float(item.get("high"), default=close)
        low = to_float(item.get("low"), default=close)
        vol = item.get("tradingVol")
        amt = item.get("tradingValue")
        conn.execute(
            "INSERT INTO index_daily(code, trade_date, open, high, low, close, volume, amount) "
            "VALUES(?,?,?,?,?,?,?,?) "
            "ON CONFLICT(code, trade_date) DO UPDATE SET "
            "open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, "
            "volume=excluded.volume, amount=excluded.amount",
            ("csiH00300", d, open_, high, low, close, vol, amt),
        )
        n += 1
    log(f"H00300 upserted {n} bars; first={norm_date(data[0].get('tradeDate'))} last={norm_date(data[-1].get('tradeDate'))}")
    return n


def spot_check(conn: sqlite3.Connection, start: str, end: str) -> list[dict]:
    """Compare DB rows to East Money detail / CNINFO for well-known names."""
    import akshare as ak

    targets = [
        ("600519", "茅台"),
        ("000001", "平安银行"),
        ("000858", "五粮液"),
        ("601318", "中国平安"),
        ("300750", "宁德时代"),
        ("688981", "中芯国际"),
        ("920000", "北交所样本"),  # may not exist; will pick a real BJ code below
        ("000049", "德赛电池-配股"),
    ]
    # pick a real Beijing code from DB if 920000 missing
    bj = conn.execute(
        "SELECT code FROM stock WHERE code LIKE '920%' OR code LIKE '8%' OR code LIKE '43%' ORDER BY code LIMIT 5"
    ).fetchall()
    if bj:
        targets[6] = (bj[0][0], "北交所")

    results = []
    for code, label in targets:
        db_rows = conn.execute(
            "SELECT ex_date, record_date, cash_per_10, bonus_per_10, transfer_per_10, rights_per_10, rights_price, source "
            "FROM corporate_action WHERE code=? AND ex_date>=? AND ex_date<=? ORDER BY ex_date",
            (code, start, end),
        ).fetchall()
        detail = []
        cninfo = []
        try:
            df = ak.stock_fhps_detail_em(symbol=code)
            for _, rec in df.iterrows():
                ex = norm_date(rec.get("除权除息日"))
                if not ex or ex < start or ex > end:
                    continue
                detail.append({
                    "ex_date": ex,
                    "record_date": norm_date(rec.get("股权登记日")),
                    "cash_per_10": to_float(rec.get("现金分红-现金分红比例")),
                    "bonus_per_10": to_float(rec.get("送转股份-送股比例")),
                    "transfer_per_10": to_float(rec.get("送转股份-转股比例")),
                    "progress": str(rec.get("方案进度") or ""),
                })
            time.sleep(0.4)
        except Exception as exc:
            detail = [{"error": str(exc)}]
        try:
            df = ak.stock_dividend_cninfo(symbol=code)
            for _, rec in df.iterrows():
                ex = norm_date(rec.get("除权日"))
                if not ex or ex < start or ex > end:
                    continue
                cninfo.append({
                    "ex_date": ex,
                    "record_date": norm_date(rec.get("股权登记日")),
                    "pay_date": norm_date(rec.get("派息日")),
                    "cash_per_10": to_float(rec.get("派息比例")),
                    "bonus_per_10": to_float(rec.get("送股比例")),
                    "transfer_per_10": to_float(rec.get("转增比例")),
                    "note": str(rec.get("实施方案分红说明") or ""),
                })
            time.sleep(0.4)
        except Exception as exc:
            cninfo = [{"error": str(exc)}]

        # match recent cash dividend if any
        matches = []
        for d in db_rows:
            ex, record, cash, bonus, transfer, rights, rprice, source = d
            hit_em = next((x for x in detail if isinstance(x, dict) and x.get("ex_date") == ex), None)
            hit_cn = next((x for x in cninfo if isinstance(x, dict) and x.get("ex_date") == ex), None)
            ok = True
            notes = []
            if hit_em:
                if abs(cash - hit_em["cash_per_10"]) > 0.011:
                    ok = False
                    notes.append(f"cash EM {hit_em['cash_per_10']} vs db {cash}")
                if abs(bonus - hit_em["bonus_per_10"]) > 0.011 or abs(transfer - hit_em["transfer_per_10"]) > 0.011:
                    ok = False
                    notes.append("bonus/transfer mismatch vs EM detail")
            if hit_cn and cash > 0:
                if abs(cash - hit_cn["cash_per_10"]) > 0.011:
                    notes.append(f"cash CNINFO {hit_cn['cash_per_10']} vs db {cash}")
            matches.append({
                "ex_date": ex,
                "db": {"cash_per_10": cash, "bonus_per_10": bonus, "transfer_per_10": transfer,
                       "rights_per_10": rights, "rights_price": rprice, "source": source},
                "eastmoney_detail": hit_em,
                "cninfo": hit_cn,
                "ok": ok,
                "notes": notes,
            })
        results.append({
            "code": code,
            "label": label,
            "db_count": len(db_rows),
            "em_detail_count": len([x for x in detail if "ex_date" in x]),
            "cninfo_count": len([x for x in cninfo if "ex_date" in x]),
            "samples": matches[-5:],
        })
        log(f"spot {code} {label}: db={len(db_rows)} em={results[-1]['em_detail_count']} cninfo={results[-1]['cninfo_count']}")
    return results


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--start", default="2005-01-01")
    ap.add_argument("--end", default="2026-12-04")
    ap.add_argument("--skip-dividends", action="store_true")
    ap.add_argument("--skip-rights", action="store_true")
    ap.add_argument("--skip-index", action="store_true")
    ap.add_argument("--skip-spot", action="store_true")
    ap.add_argument("--only-spot", action="store_true")
    args = ap.parse_args()

    LOG_DIR.mkdir(parents=True, exist_ok=True)
    if not args.db.exists():
        log(f"missing db {args.db}")
        return 1

    conn = sqlite3.connect(str(args.db))
    conn.execute("PRAGMA journal_mode=WAL")
    ensure_schema(conn)
    codes = load_stock_codes(conn)
    log(f"stock codes: {len(codes)}")

    if args.only_spot:
        trace = {"spot_checks": spot_check(conn, args.start, args.end), "generated_at": datetime.now().isoformat(timespec="seconds")}
        TRACE_PATH.write_text(json.dumps(trace, ensure_ascii=False, indent=2), encoding="utf-8")
        log(f"wrote {TRACE_PATH}")
        return 0

    all_rows: list[dict] = []
    if not args.skip_dividends:
        all_rows.extend(fetch_dividends_em(codes, args.start, args.end))
    if not args.skip_rights:
        all_rows.extend(fetch_rights_em(codes, args.start, args.end))

    if all_rows:
        # clear overlapping dividend/rights we are about to replace? Prefer upsert only.
        n = upsert_actions(conn, all_rows)
        conn.commit()
        log(f"upserted corporate_action rows: {n}")
    else:
        log("no corporate_action rows to upsert")

    if not args.skip_index:
        import_h00300(conn, "2005-04-08", args.end)
        conn.commit()

    counts = {
        "corporate_action": conn.execute("SELECT COUNT(*) FROM corporate_action").fetchone()[0],
        "corporate_action_in_range": conn.execute(
            "SELECT COUNT(*) FROM corporate_action WHERE ex_date>=? AND ex_date<=?",
            (args.start, args.end),
        ).fetchone()[0],
        "csiH00300_bars": conn.execute(
            "SELECT COUNT(*) FROM index_daily WHERE code='csiH00300'"
        ).fetchone()[0],
        "with_cash": conn.execute("SELECT COUNT(*) FROM corporate_action WHERE cash_per_10>0").fetchone()[0],
        "with_bonus_or_transfer": conn.execute(
            "SELECT COUNT(*) FROM corporate_action WHERE bonus_per_10>0 OR transfer_per_10>0"
        ).fetchone()[0],
        "with_rights": conn.execute("SELECT COUNT(*) FROM corporate_action WHERE rights_per_10>0").fetchone()[0],
    }
    log(f"counts: {counts}")

    spot = [] if args.skip_spot else spot_check(conn, args.start, args.end)
    trace = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "db": str(args.db),
        "range": {"start": args.start, "end": args.end},
        "sources": {
            "dividends": "ak.stock_fhps_em (East Money RPT_SHAREBONUS_DET by report quarter); ratios are 每10股",
            "rights": "ak.stock_pg_em (East Money 配股); ex_date≈缴款起始日",
            "benchmark": "CSIndex https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=H00300",
        },
        "counts": counts,
        "spot_checks": spot,
        "gaps": [
            "Only plans with 方案进度 containing 实施/完成 are kept from fhps_em.",
            "配股 ex_date uses 缴款起始日 (fallback 股权登记日); not every historical 配股 may list 除权日 explicitly.",
            "cash_per_10 / bonus_per_10 / transfer_per_10 / rights_per_10 are 每10股 units.",
            "Pay dates are often missing from fhps_em; cninfo spot-check fills some.",
        ],
    }
    TRACE_PATH.write_text(json.dumps(trace, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"wrote {TRACE_PATH}")
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
