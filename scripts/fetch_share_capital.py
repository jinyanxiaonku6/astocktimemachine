#!/usr/bin/env python3
"""Fetch historical 总股本 change history for every stock in data/online.sqlite.

Primary: CNINFO 巨潮资讯 股本变动 via ak.stock_share_change_cninfo (unit 万股, 变动日期).
Fallback / cross-check: East Money 股本结构 via ak.stock_zh_a_gbjg_em (unit 股, 变更日期).

Raw per-stock JSON cached under data-logs/market-cap/raw/<code>.json (resumable).
"""
from __future__ import annotations
import argparse, json, sqlite3, sys, time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
import akshare as ak
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data-logs" / "market-cap" / "raw"
RAW.mkdir(parents=True, exist_ok=True)


def em_symbol(code: str, market: str) -> str:
    return f"{code}.{market.upper()}"


def fetch_one(code: str, market: str, with_em: bool = False) -> dict:
    out = {"code": code, "market": market, "cninfo": None, "em": None, "errors": []}
    for attempt in range(3):
        try:
            d = ak.stock_share_change_cninfo(symbol=code, start_date="19900101", end_date="20261231")
            rows = []
            if d is not None and len(d):
                for _, r in d.iterrows():
                    rows.append({
                        "change_date": None if pd.isna(r.get("变动日期")) else str(pd.Timestamp(r["变动日期"]).date()),
                        "ann_date": None if pd.isna(r.get("公告日期")) else str(pd.Timestamp(r["公告日期"]).date()),
                        "total_wan": None if pd.isna(r.get("总股本")) else float(r["总股本"]),
                        "reason": None if pd.isna(r.get("变动原因")) else str(r["变动原因"]),
                    })
            out["cninfo"] = rows
            break
        except KeyError as e:  # empty response frame -> no rows
            out["cninfo"] = []
            out["errors"].append(f"cninfo-empty:{e}")
            break
        except Exception as e:  # noqa
            out["errors"].append(f"cninfo:{type(e).__name__}:{e}"[:200])
            time.sleep(1.5 * (attempt + 1))
    need_em = with_em or not out["cninfo"]
    for attempt in range(2 if need_em else 0):
        try:
            d = ak.stock_zh_a_gbjg_em(symbol=em_symbol(code, market))
            rows = []
            if d is not None and len(d):
                for _, r in d.iterrows():
                    rows.append({
                        "change_date": None if pd.isna(r.get("变更日期")) else str(pd.Timestamp(r["变更日期"]).date()),
                        "total": None if pd.isna(r.get("总股本")) else float(r["总股本"]),
                        "reason": None if pd.isna(r.get("变动原因")) else str(r["变动原因"]),
                    })
            out["em"] = rows
            break
        except Exception as e:  # noqa
            out["errors"].append(f"em:{type(e).__name__}:{e}"[:200])
            time.sleep(1.5 * (attempt + 1))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(ROOT / "data" / "online.sqlite"))
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--codes", default="")
    ap.add_argument("--refetch-failed", action="store_true")
    ap.add_argument("--with-em", action="store_true", help="always fetch East Money too (cross-check)")
    a = ap.parse_args()
    con = sqlite3.connect(a.db)
    stocks = con.execute("select code, market from stock order by code").fetchall()
    if a.codes:
        want = set(a.codes.split(","))
        stocks = [s for s in stocks if s[0] in want]
    todo = []
    for code, market in stocks:
        p = RAW / f"{code}.json"
        if p.exists():
            if not a.refetch_failed:
                continue
            j = json.loads(p.read_text())
            if j.get("cninfo"):
                continue
        todo.append((code, market))
    print(f"todo {len(todo)} of {len(stocks)}", flush=True)
    done = 0
    with ProcessPoolExecutor(a.workers) as ex:
        futs = {ex.submit(fetch_one, c, m, a.with_em): c for c, m in todo}
        for f in as_completed(futs):
            r = f.result()
            (RAW / f"{r['code']}.json").write_text(json.dumps(r, ensure_ascii=False))
            done += 1
            if done % 100 == 0:
                print(f"{time.strftime('%H:%M:%S')} {done}/{len(todo)}", flush=True)
    print("done", flush=True)


if __name__ == "__main__":
    main()
