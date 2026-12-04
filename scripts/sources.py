"""Public-market readers used by the importer.

The web app never calls these. It only reads SQLite. A later iFinD
implementation should yield the same records from this module and leave the
database tables and the UI alone.

Prices are unadjusted (不复权). Forward-adjusted history embeds dividends that
had not happened yet, so it is not a point-in-time price.
"""

from __future__ import annotations

import math
import os
import re
import time
from dataclasses import dataclass
from typing import Protocol

os.environ.setdefault("TQDM_DISABLE", "1")

import akshare as ak  # noqa: E402
import pandas as pd  # noqa: E402


@dataclass(frozen=True)
class Bar:
    trade_date: str
    open: float
    high: float
    low: float
    close: float
    volume: float | None
    amount: float | None
    turnover: float | None = None


@dataclass(frozen=True)
class Constituent:
    code: str
    name: str
    in_date: str


@dataclass(frozen=True)
class Listing:
    code: str
    name: str
    list_date: str
    source: str
    delist_date: str | None = None


@dataclass(frozen=True)
class IndustrySeries:
    code: str
    name: str
    bars: list[Bar]


@dataclass(frozen=True)
class IndustryMembership:
    code: str
    industry_code: str
    industry_name: str


class MarketSource(Protocol):
    """Vendor boundary. iFinD can implement the same methods."""

    name: str

    def index_daily(self, symbol: str, start: str, end: str) -> list[Bar]: ...

    def stock_daily(self, code: str, start: str, end: str) -> list[Bar]: ...

    def csi300_constituents(self) -> list[Constituent]: ...

    def listings(self) -> dict[str, Listing]: ...

    def all_a_share_listings(self) -> dict[str, Listing]: ...

    def all_a_share_listings(self) -> dict[str, Listing]:
        """Every A share the exchanges publish: listed now on 沪/深/北, plus
        沪/深 terminated listings with their delisting dates, so a past date
        is not limited to today's survivors."""
        found = dict(self.listings())
        bj = _retry("北交所 名单", lambda: ak.stock_info_bj_name_code())
        if bj is not None:
            for record in bj.to_dict(orient="records"):
                code = norm_code(record.get("证券代码"))
                list_date = as_iso(record.get("上市日期"))
                name = str(record.get("证券简称") or "").strip()
                if code and list_date and name:
                    found[code] = Listing(code=code, name=name, list_date=list_date, source="bse")
        current = set(found)
        sh = _retry("上交所 终止上市", lambda: ak.stock_info_sh_delist(symbol="全部"))
        if sh is not None:
            for record in sh.to_dict(orient="records"):
                code = norm_code(record.get("公司代码"))
                list_date = as_iso(record.get("上市日期"))
                delist = as_iso(record.get("暂停上市日期"))
                name = str(record.get("公司简称") or "").strip()
                if code and list_date and code not in current and code.startswith("6"):
                    found[code] = Listing(code=code, name=name or code, list_date=list_date, source="sse_delist", delist_date=delist)
        sz = _retry("深交所 终止上市", lambda: ak.stock_info_sz_delist(symbol="终止上市公司"))
        if sz is not None:
            for record in sz.to_dict(orient="records"):
                code = norm_code(record.get("证券代码"))
                list_date = as_iso(record.get("上市日期"))
                delist = as_iso(record.get("终止上市日期"))
                name = str(record.get("证券简称") or "").strip()
                if code and list_date and code not in current and code.startswith(("0", "3")):
                    found[code] = Listing(code=code, name=name or code, list_date=list_date, source="szse_delist", delist_date=delist)
        return found

    def sw_industries(self) -> list[IndustrySeries]: ...

    def sw_membership(self) -> dict[str, IndustryMembership]: ...


def as_iso(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    if hasattr(value, "strftime"):
        text = value.strftime("%Y-%m-%d")  # type: ignore[attr-defined]
        return text if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None
    text = str(value).strip()
    if not text or text.lower() in {"nan", "none", "nat", "--", "null"}:
        return None
    text = text.replace("/", "-").replace(".", "-")
    if re.fullmatch(r"\d{8}", text):
        text = f"{text[0:4]}-{text[4:6]}-{text[6:8]}"
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text[:10]):
        return text[:10]
    return None


def norm_code(value: object) -> str:
    text = str(value).strip().upper().split(".")[0]
    digits = re.sub(r"\D", "", text)
    if not digits:
        return ""
    return digits.zfill(6)[-6:]


def market_of(code: str) -> str:
    # 北交所 moved to 920xxx codes in 2024-2025; 4xxxxx/8xxxxx are the old codes.
    if code.startswith(("92", "4", "8")):
        return "bj"
    if code.startswith(("5", "6", "9")):
        return "sh"
    if code.startswith(("4", "8")):
        return "bj"
    if code.startswith(("0", "1", "2", "3")):
        return "sz"
    raise ValueError(f"无法判断市场：{code}")


def sina_symbol(code: str) -> str:
    return market_of(code) + code


def _retry(label: str, fn, attempts: int = 4):
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001
            last = exc
            print(f"  {label} 第 {attempt + 1} 次失败：{exc}", flush=True)
            time.sleep(min(20, 2**attempt))
    print(f"  {label} 放弃：{last}", flush=True)
    return None


def _num(value: object) -> float | None:
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except TypeError:
        pass
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return number


def bars_from_frame(
    frame: pd.DataFrame,
    columns: dict[str, str],
    start: str,
    end: str,
) -> list[Bar]:
    if frame is None or frame.empty:
        return []
    start_iso = f"{start[0:4]}-{start[4:6]}-{start[6:8]}" if len(start) == 8 else start
    end_iso = f"{end[0:4]}-{end[4:6]}-{end[6:8]}" if len(end) == 8 else end
    rows: list[Bar] = []
    seen: set[str] = set()
    for record in frame.to_dict(orient="records"):
        trade_date = as_iso(record.get(columns["date"]))
        if trade_date is None or trade_date < start_iso or trade_date > end_iso:
            continue
        open_ = _num(record.get(columns["open"]))
        high = _num(record.get(columns["high"]))
        low = _num(record.get(columns["low"]))
        close = _num(record.get(columns["close"]))
        if None in (open_, high, low, close):
            continue
        assert open_ is not None and high is not None and low is not None and close is not None
        if close <= 0 or high < low:
            continue
        if min(open_, close) < low - 0.02 or max(open_, close) > high + 0.02:
            continue
        volume = _num(record.get(columns["volume"])) if columns.get("volume") else None
        amount = _num(record.get(columns["amount"])) if columns.get("amount") else None
        turnover = _num(record.get(columns["turnover"])) if columns.get("turnover") else None
        if trade_date in seen:
            continue
        seen.add(trade_date)
        rows.append(
            Bar(
                trade_date=trade_date,
                open=open_,
                high=high,
                low=low,
                close=close,
                volume=volume,
                amount=amount,
                turnover=turnover,
            )
        )
    rows.sort(key=lambda bar: bar.trade_date)
    return rows


class AkSharePublicSource:
    """Sina daily bars, exchange listing lists, Shenwan published indexes.

    Constituents are the current CSI 300 list from Sina, not the historical
    membership. `in_date` is the date Sina prints on that page.
    """

    name = "akshare-sina-sw-exchange"

    def index_daily(self, symbol: str, start: str, end: str) -> list[Bar]:
        frame = ak.index_zh_daily_sina(symbol=symbol)
        return bars_from_frame(
            frame,
            {
                "date": "date",
                "open": "open",
                "high": "high",
                "low": "low",
                "close": "close",
                "volume": "volume",
            },
            start,
            end,
        )

    def stock_daily(self, code: str, start: str, end: str) -> list[Bar]:
        frame = ak.stock_zh_a_hist_sina(
            symbol=sina_symbol(code),
            start_date=start,
            end_date=end,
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
            start,
            end,
        )

    def csi300_constituents(self) -> list[Constituent]:
        frame = ak.index_stock_cons(symbol="000300")
        found: dict[str, Constituent] = {}
        for record in frame.to_dict(orient="records"):
            code = norm_code(record.get("品种代码"))
            in_date = as_iso(record.get("纳入日期"))
            name = str(record.get("品种名称") or "").strip()
            if not code or in_date is None:
                continue
            previous = found.get(code)
            if previous is None or in_date < previous.in_date:
                found[code] = Constituent(code=code, name=name, in_date=in_date)
        return list(found.values())

    def listings(self) -> dict[str, Listing]:
        found: dict[str, Listing] = {}
        frames = []
        for symbol in ("主板A股", "科创板"):
            frame = _retry(f"上交所 {symbol}", lambda symbol=symbol: ak.stock_info_sh_name_code(symbol=symbol))
            if frame is not None:
                frames.append(frame)
        for frame in frames:
            for record in frame.to_dict(orient="records"):
                code = norm_code(record.get("证券代码"))
                list_date = as_iso(record.get("上市日期"))
                name = str(record.get("证券简称") or record.get("公司简称") or "").strip()
                if code and list_date and name:
                    found[code] = Listing(code=code, name=name, list_date=list_date, source="sse")
        sz = _retry("深交所 A股列表", lambda: ak.stock_info_sz_name_code(symbol="A股列表"))
        if sz is None:
            return found
        for record in sz.to_dict(orient="records"):
            code = norm_code(record.get("A股代码"))
            list_date = as_iso(record.get("A股上市日期"))
            name = str(record.get("A股简称") or "").strip()
            if code and list_date and name:
                found[code] = Listing(code=code, name=name, list_date=list_date, source="szse")
        return found

    def all_a_share_listings(self) -> dict[str, Listing]:
        """Every A share the exchanges publish: listed now on 沪/深/北, plus
        沪/深 terminated listings with their delisting dates, so a past date
        is not limited to today's survivors."""
        found = dict(self.listings())
        bj = _retry("北交所 名单", lambda: ak.stock_info_bj_name_code())
        if bj is not None:
            for record in bj.to_dict(orient="records"):
                code = norm_code(record.get("证券代码"))
                list_date = as_iso(record.get("上市日期"))
                name = str(record.get("证券简称") or "").strip()
                if code and list_date and name:
                    found[code] = Listing(code=code, name=name, list_date=list_date, source="bse")
        current = set(found)
        sh = _retry("上交所 终止上市", lambda: ak.stock_info_sh_delist(symbol="全部"))
        if sh is not None:
            for record in sh.to_dict(orient="records"):
                code = norm_code(record.get("公司代码"))
                list_date = as_iso(record.get("上市日期"))
                delist = as_iso(record.get("暂停上市日期"))
                name = str(record.get("公司简称") or "").strip()
                if code and list_date and code not in current and code.startswith("6"):
                    found[code] = Listing(code=code, name=name or code, list_date=list_date, source="sse_delist", delist_date=delist)
        sz = _retry("深交所 终止上市", lambda: ak.stock_info_sz_delist(symbol="终止上市公司"))
        if sz is not None:
            for record in sz.to_dict(orient="records"):
                code = norm_code(record.get("证券代码"))
                list_date = as_iso(record.get("上市日期"))
                delist = as_iso(record.get("终止上市日期"))
                name = str(record.get("证券简称") or "").strip()
                if code and list_date and code not in current and code.startswith(("0", "3")):
                    found[code] = Listing(code=code, name=name or code, list_date=list_date, source="szse_delist", delist_date=delist)
        return found

    def sw_industries(self) -> list[IndustrySeries]:
        info = ak.index_first_info_sw()
        series: list[IndustrySeries] = []
        for record in info.to_dict(orient="records"):
            raw = str(record.get("行业代码") or "")
            code = raw.split(".")[0].strip()
            name = str(record.get("行业名称") or "").strip()
            if not code or not name:
                continue
            try:
                frame = ak.index_hist_sw(symbol=code, period="day")
            except Exception as exc:  # noqa: BLE001
                print(f"  行业指数失败 {code} {name}: {exc}", flush=True)
                continue
            bars = bars_from_frame(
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
                "19900101",
                "20991231",
            )
            series.append(IndustrySeries(code=code, name=name, bars=bars))
        return series

    def sw_membership(self) -> dict[str, IndustryMembership]:
        info = ak.index_first_info_sw()
        found: dict[str, IndustryMembership] = {}
        for record in info.to_dict(orient="records"):
            industry_code = str(record.get("行业代码") or "").split(".")[0].strip()
            industry_name = str(record.get("行业名称") or "").strip()
            if not industry_code:
                continue
            try:
                frame = ak.index_component_sw(symbol=industry_code)
            except Exception as exc:  # noqa: BLE001
                print(f"  行业成分失败 {industry_code} {industry_name}: {exc}", flush=True)
                continue
            for row in frame.to_dict(orient="records"):
                code = norm_code(row.get("证券代码"))
                if not code or code in found:
                    continue
                found[code] = IndustryMembership(
                    code=code,
                    industry_code=industry_code,
                    industry_name=industry_name,
                )
        return found
