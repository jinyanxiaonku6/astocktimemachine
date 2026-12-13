#!/usr/bin/env python3
"""Import dated point-in-time historical stock names into `stock_name`.

Sources (100% official / primary-source dated, zero guessed dates):
  1. SZSE official name-change table (`ak.stock_info_sz_change_name(symbol="简称变更")`,
     CATALOGID=SSGSGMXX): ~7,500+ dated changes across ~3,100+ Shenzhen stocks (1994-present).
  2. Curated verified records in `data/name_history.json` (covering key SSE blue-chip renames
     with official SSE/CNINFO effective dates; takes precedence when overlapping).

Upserts via `ON CONFLICT(code, start_date) DO UPDATE` — zero DELETE statements,
and Segment 0 always aligns to `stock.list_date` so existing `is_pit=0` fallback
rows are cleanly replaced without overlapping ranges.

Usage:
  python scripts/import_name_history.py --turso --dry-run
  python scripts/import_name_history.py --turso
  python scripts/import_name_history.py --local data/online.sqlite --turso
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import subprocess
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import akshare as ak  # noqa: E402
from sources import as_iso, norm_code  # noqa: E402

TURSO_HELPER = ROOT / "scripts" / "turso_batch_exec.mjs"
CURATED_PATH = ROOT / "data" / "name_history.json"
LOG_DIR = ROOT / "data-logs" / "name-history"


def clean_name(raw: object) -> str:
    if raw is None:
        return ""
    s = unicodedata.normalize("NFKC", str(raw)).strip()
    if not s or s.lower() in {"nan", "none", "--"}:
        return ""
    return re.sub(r"\s+", "", s)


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


def turso_exec(statements: list[dict], batch_size: int = 200) -> dict:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = LOG_DIR / "_tmp_name_exec.jsonl"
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


def load_stocks(local_path: Path | None, use_turso: bool) -> dict[str, dict]:
    sql = "SELECT code, name, list_date, delist_date FROM stock ORDER BY code"
    if local_path is not None:
        conn = sqlite3.connect(local_path)
        conn.row_factory = sqlite3.Row
        rows = [dict(r) for r in conn.execute(sql).fetchall()]
        conn.close()
    elif use_turso:
        rows = turso_query(sql)
    else:
        raise SystemExit("Pass --local <path> and/or --turso")
    return {str(r["code"]): r for r in rows}


def build_szse_segments(stocks: dict[str, dict]) -> tuple[dict[str, list[dict]], dict]:
    df = ak.stock_info_sz_change_name(symbol="简称变更")
    by_code: dict[str, list[tuple[str, str, str]]] = defaultdict(list)
    skipped_unknown = 0
    skipped_noop = 0
    for rec in df.to_dict(orient="records"):
        code = norm_code(rec.get("证券代码"))
        if code not in stocks:
            skipped_unknown += 1
            continue
        change_date = as_iso(rec.get("变更日期"))
        old_name = clean_name(rec.get("变更前简称"))
        new_name = clean_name(rec.get("变更后简称"))
        if not change_date or not old_name or not new_name:
            continue
        if old_name == new_name:
            skipped_noop += 1
            continue
        by_code[code].append((change_date, old_name, new_name))

    out: dict[str, list[dict]] = {}
    tail_mismatch = 0
    for code, events in by_code.items():
        list_date = stocks[code].get("list_date") or "1990-01-01"
        # Preserve exchange row order within same date, sort by date ascending
        events.sort(key=lambda x: x[0])
        # Collapse same-date transitions to (date, earliest_old, latest_new)
        dedup: list[tuple[str, str, str]] = []
        for d, old_n, new_n in events:
            if dedup and dedup[-1][0] == d:
                dedup[-1] = (d, dedup[-1][1], new_n)
            else:
                dedup.append((d, old_n, new_n))
        dedup = [(d, o, n) for d, o, n in dedup if o != n]
        if not dedup:
            continue

        # Determine initial name active on list_date
        after_list = [(d, o, n) for d, o, n in dedup if d > list_date]
        on_or_before = [(d, o, n) for d, o, n in dedup if d <= list_date]
        if on_or_before:
            init_name = on_or_before[-1][2]
        elif after_list:
            init_name = after_list[0][1]
        else:
            continue

        segments: list[dict] = []
        note = "深交所证券简称变更记录(SSGSGMXX / ak.stock_info_sz_change_name)"
        if not after_list:
            segments.append({
                "code": code,
                "name": init_name,
                "start_date": list_date,
                "end_date": None,
                "is_pit": 1,
                "source_note": note,
            })
        else:
            segments.append({
                "code": code,
                "name": init_name,
                "start_date": list_date,
                "end_date": after_list[0][0],
                "is_pit": 1,
                "source_note": note,
            })
            for i, (d, _old_n, new_n) in enumerate(after_list):
                nxt_d = after_list[i + 1][0] if i + 1 < len(after_list) else None
                segments.append({
                    "code": code,
                    "name": new_n,
                    "start_date": d,
                    "end_date": nxt_d,
                    "is_pit": 1,
                    "source_note": note,
                })

        # Collapse adjacent segments with identical cleaned names
        merged: list[dict] = []
        for seg in segments:
            if merged and merged[-1]["name"] == seg["name"]:
                merged[-1]["end_date"] = seg["end_date"]
            else:
                merged.append(seg)

        cur_clean = clean_name(stocks[code].get("name"))
        if cur_clean and merged[-1]["name"] != cur_clean:
            tail_mismatch += 1
        out[code] = merged

    stats = {
        "szse_raw_rows": len(df),
        "szse_codes_matched": len(out),
        "szse_segments": sum(len(v) for v in out.values()),
        "skipped_unknown_codes": skipped_unknown,
        "skipped_noop_changes": skipped_noop,
        "tail_mismatch_vs_stock_name": tail_mismatch,
    }
    return out, stats


def load_curated_segments(stocks: dict[str, dict]) -> dict[str, list[dict]]:
    if not CURATED_PATH.exists():
        return {}
    raw = json.loads(CURATED_PATH.read_text(encoding="utf-8"))
    by_code: dict[str, list[dict]] = defaultdict(list)
    for item in raw:
        code = str(item["code"]).zfill(6)
        if code not in stocks:
            continue
        by_code[code].append({
            "code": code,
            "name": clean_name(item["name"]),
            "start_date": item["startDate"],
            "end_date": item.get("endDate"),
            "is_pit": 1,
            "source_note": item.get("sourceNote") or "data/name_history.json",
        })
    for code in by_code:
        by_code[code].sort(key=lambda r: r["start_date"])
    return dict(by_code)


def validate_segments(all_by_code: dict[str, list[dict]], stocks: dict[str, dict]) -> None:
    for code, segs in all_by_code.items():
        list_date = stocks[code].get("list_date") or "1990-01-01"
        assert segs, f"{code}: empty segments"
        assert segs[0]["start_date"] == list_date, f"{code}: first start_date {segs[0]['start_date']} != list_date {list_date}"
        for i, seg in enumerate(segs):
            assert seg["name"], f"{code}: empty name"
            if i + 1 < len(segs):
                assert seg["end_date"] == segs[i + 1]["start_date"], f"{code}: gap/overlap at {seg}"
                assert seg["start_date"] < seg["end_date"], f"{code}: non-increasing {seg}"
            else:
                assert seg["end_date"] is None, f"{code}: last segment end_date not None"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--local", default="")
    ap.add_argument("--turso", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    local_path = Path(args.local).resolve() if args.local else None

    stocks = load_stocks(local_path, args.turso)
    szse_map, stats = build_szse_segments(stocks)
    curated_map = load_curated_segments(stocks)

    # Merge: curated takes precedence on overlap (e.g., 000001 + curated SSE blue chips)
    combined = dict(szse_map)
    for code, segs in curated_map.items():
        combined[code] = segs

    validate_segments(combined, stocks)
    all_rows = [seg for code in sorted(combined) for seg in combined[code]]
    stats["curated_codes"] = len(curated_map)
    stats["total_pit_codes"] = len(combined)
    stats["total_pit_rows"] = len(all_rows)
    print(json.dumps(stats, ensure_ascii=False, indent=2), flush=True)

    # Spot-check famous samples
    for sample in ("000001", "000002", "000858", "002220", "300064", "600606", "601360", "601211", "603268", "603501"):
        if sample in combined:
            trail = " -> ".join(f"{r['start_date']}:{r['name']}" for r in combined[sample])
            print(f"  [{sample}] {trail}", flush=True)

    if args.dry_run:
        print("[dry-run] Validated all segments; no DB writes performed.", flush=True)
        return

    upsert_sql = """
    INSERT INTO stock_name (code, name, start_date, end_date, is_pit, source_note)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(code, start_date) DO UPDATE SET
      name = excluded.name,
      end_date = excluded.end_date,
      is_pit = excluded.is_pit,
      source_note = excluded.source_note
    """

    if local_path:
        conn = sqlite3.connect(local_path)
        conn.executemany(
            upsert_sql,
            [(r["code"], r["name"], r["start_date"], r["end_date"], r["is_pit"], r["source_note"]) for r in all_rows],
        )
        conn.commit()
        conn.close()
        print(f"Local DB updated: {len(all_rows)} rows upserted across {len(combined)} stocks.", flush=True)

    if args.turso:
        stmts = [
            {
                "sql": upsert_sql,
                "args": [r["code"], r["name"], r["start_date"], r["end_date"], r["is_pit"], r["source_note"]],
            }
            for r in all_rows
        ]
        # Also update stock.name for 603268 if renamed after last stock list sync? No — stock_name already overrides display!
        res = turso_exec(stmts, batch_size=200)
        print(f"Turso updated: {json.dumps(res)}", flush=True)


if __name__ == "__main__":
    main()
