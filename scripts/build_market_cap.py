#!/usr/bin/env python3
"""Compute stock_daily.total_mv (总市值, 元) from 总股本 change history.

total_mv(code, d) = round(close(code, d) * total_shares(code, d))
  close: unadjusted close in stock_daily (meta.price_adjust = 'none')
  total_shares: latest 总股本 record with change date <= d (all share classes,
                A + B + H + 限售, as reported by CNINFO).

Inputs : data-logs/market-cap/raw/<code>.json (scripts/fetch_share_capital.py)
Outputs: data/market-cap/share_capital.sqlite (table share_capital, small)
         stock_daily.total_mv + index idx_stock_daily_mv(trade_date, total_mv)
         meta keys total_mv_*; data-logs/market-cap/build-report.json
"""
from __future__ import annotations
import argparse, json, sqlite3, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data-logs" / "market-cap" / "raw"


def series_for(j: dict) -> tuple[list[tuple[str, float, str, str | None]], str]:
    """Return [(change_date, shares, source, reason)] sorted, and source label."""
    rows = []
    src = "cninfo"
    for r in j.get("cninfo") or []:
        if r.get("change_date") and r.get("total_wan") and r["total_wan"] > 0:
            rows.append((r["change_date"], r.get("ann_date") or "", r["total_wan"] * 1e4, "cninfo", r.get("reason")))
    if not rows:
        src = "em"
        for r in j.get("em") or []:
            if r.get("change_date") and r.get("total") and r["total"] > 0:
                rows.append((r["change_date"], "", float(r["total"]), "em", r.get("reason")))
    if not rows:
        return [], "none"
    rows.sort(key=lambda x: (x[0], x[1]))
    out: dict[str, tuple] = {}
    for d, _ann, shares, s, reason in rows:  # same day: keep latest announcement
        out[d] = (d, shares, s, reason)
    ser = list(out.values())
    return drop_early_periodic(ser), src


def _days(a: str, b: str) -> int:
    from datetime import date
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def drop_early_periodic(ser: list[tuple]) -> list[tuple]:
    """CNINFO 定期报告 snapshots (06-30 / 12-31) sometimes already carry a change
    whose own record is dated a few days later (e.g. 600519 2004-06-30 vs 送转
    2004-07-01). Drop such a snapshot so the new 总股本 starts on the event date."""
    keep = []
    for i, row in enumerate(ser):
        d, shares, _s, reason = row
        prev = keep[-1][1] if keep else None
        if reason and "定期报告" in reason and prev is not None and abs(shares - prev) > 0.5:
            nxt = next((r for r in ser[i + 1:] if not (r[3] and "定期报告" in r[3])), None)
            if nxt and abs(nxt[1] - shares) <= 0.5 and _days(d, nxt[0]) <= 45:
                continue
        keep.append(row)
    return keep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(ROOT / "data" / "online.sqlite"))
    ap.add_argument("--capital-db", default=str(ROOT / "data" / "market-cap" / "share_capital.sqlite"))
    ap.add_argument("--skip-update", action="store_true")
    a = ap.parse_args()

    con = sqlite3.connect(a.db)
    stocks = con.execute("SELECT code, market, list_date, delist_date FROM stock ORDER BY code").fetchall()

    cap_path = Path(a.capital_db)
    cap_path.parent.mkdir(parents=True, exist_ok=True)
    if cap_path.exists():
        cap_path.unlink()
    cap = sqlite3.connect(cap_path)
    cap.executescript("""
    CREATE TABLE share_capital (
      code TEXT NOT NULL, change_date TEXT NOT NULL, total_shares REAL NOT NULL,
      source TEXT NOT NULL, reason TEXT, PRIMARY KEY (code, change_date)
    ) WITHOUT ROWID;
    """)
    report = {"stocks": len(stocks), "by_source": {"cninfo": 0, "em": 0, "none": 0}, "no_data": [], "missing_raw": []}
    for code, market, _ld, _dd in stocks:
        p = RAW / f"{code}.json"
        if not p.exists():
            report["missing_raw"].append(code)
            report["by_source"]["none"] += 1
            continue
        ser, src = series_for(json.loads(p.read_text()))
        report["by_source"][src] += 1
        if not ser:
            report["no_data"].append(code)
        cap.executemany("INSERT INTO share_capital VALUES (?,?,?,?,?)", [(code, d, sh, s, r) for d, sh, s, r in ser])
    cap.commit()
    report["share_capital_rows"] = cap.execute("SELECT COUNT(*) FROM share_capital").fetchone()[0]
    cap.close()

    if a.skip_update:
        print(json.dumps(report, ensure_ascii=False)[:2000]); return

    t0 = time.time()
    cols = [r[1] for r in con.execute("PRAGMA table_info(stock_daily)")]
    if "total_mv" not in cols:
        con.execute("ALTER TABLE stock_daily ADD COLUMN total_mv REAL")
    con.execute("DROP INDEX IF EXISTS idx_stock_daily_mv")
    con.execute(f"ATTACH DATABASE '{cap_path}' AS cap")
    con.execute("PRAGMA cache_size=-1000000")
    con.execute("PRAGMA temp_store=FILE")
    con.execute("""
      UPDATE stock_daily SET total_mv = (
        SELECT CASE WHEN stock_daily.close > 0 THEN ROUND(stock_daily.close * c.total_shares) END
        FROM cap.share_capital c
        WHERE c.code = stock_daily.code AND c.change_date <= stock_daily.trade_date
        ORDER BY c.change_date DESC LIMIT 1
      )
    """)
    con.commit()
    report["update_seconds"] = round(time.time() - t0)
    t1 = time.time()
    con.execute("CREATE INDEX idx_stock_daily_mv ON stock_daily(trade_date, total_mv)")
    con.commit()
    report["index_seconds"] = round(time.time() - t1)
    con.execute("DETACH DATABASE cap")
    n, filled = con.execute("SELECT COUNT(*), COUNT(total_mv) FROM stock_daily").fetchone()
    report["rows"] = n
    report["rows_with_mv"] = filled
    report["rows_without_mv"] = n - filled
    report["codes_with_null_rows"] = con.execute(
        "SELECT COUNT(DISTINCT code) FROM stock_daily WHERE total_mv IS NULL").fetchone()[0]
    for k, v in {
        "total_mv_unit": "元",
        "total_mv_formula": "round(不复权收盘价 × 当日总股本)",
        "total_mv_source": "巨潮资讯 股本变动 (ak.stock_share_change_cninfo)；无巨潮记录时用东方财富 股本结构 (ak.stock_zh_a_gbjg_em)",
        "total_mv_built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }.items():
        con.execute("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (k, v))
    con.commit()
    out = ROOT / "data-logs" / "market-cap" / "build-report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(json.dumps({k: v for k, v in report.items() if k not in ("no_data", "missing_raw")}, ensure_ascii=False))
    print("no_data", len(report["no_data"]), report["no_data"][:30])


if __name__ == "__main__":
    main()
