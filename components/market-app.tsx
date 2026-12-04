"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KlineChart } from "@/components/kline-chart";
import { cn } from "@/lib/utils";
import {
  CATEGORY_LABEL,
  formatAmount,
  formatCnDate,
  formatHands,
  formatNumber,
  formatPct,
  formatWeekday,
  toneClass,
} from "@/lib/format";
import type { Category, Kline, Selection, Session, StockPage, StockQuote, StockSort } from "@/lib/types";

const RANGES = [
  { id: "120", label: "120日" },
  { id: "250", label: "250日" },
  { id: "all", label: "截至观察日" },
] as const;

type SortKey = StockSort;
const PAGE_SIZE = 50;

export function MarketApp({ initialDate }: { initialDate: string }) {
  const [asOf, setAsOf] = useState(initialDate);
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<Selection>({ kind: "index", code: "sh000001" });
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("250");
  const [kline, setKline] = useState<Kline | null>(null);
  const [klineMessage, setKlineMessage] = useState<string | null>(null);
  const [klineLoading, setKlineLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [industry, setIndustry] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("pct");
  const [eventCat, setEventCat] = useState<Category | "all">("all");
  const [eventQuery, setEventQuery] = useState("");
  const [pendingJump, setPendingJump] = useState<string | null>(null);
  const sessionCacheRef = useRef(new Map<string, Session>());
  const sessionPrefetchRef = useRef(new Set<string>());
  const stockCountRef = useRef(PAGE_SIZE);
  const lastStockAsOfRef = useRef<string | null>(null);

  function cacheSession(next: Session) {
    sessionCacheRef.current.set(next.asOf, next);
  }

  function goToDate(next: string | null | undefined) {
    if (!next) return;
    const cached = sessionCacheRef.current.get(next);
    if (cached) setSession(cached);
    setAsOf(next);
  }

  const controlSession = session?.asOf === asOf ? session : null;

  useEffect(() => {
    function prefetchSession(date: string | null | undefined) {
      if (!date || sessionCacheRef.current.has(date) || sessionPrefetchRef.current.has(date)) return;
      sessionPrefetchRef.current.add(date);
      fetch(`/api/session?asOf=${date}`, { cache: "no-store" })
        .then(async (response) => {
          const body = await response.json();
          if (!response.ok) return;
          cacheSession(body as Session);
        })
        .catch(() => {})
        .finally(() => {
          sessionPrefetchRef.current.delete(date);
        });
    }

    const url = new URL(window.location.href);
    url.searchParams.set("date", asOf);
    window.history.replaceState(null, "", url);

    const cached = sessionCacheRef.current.get(asOf);
    if (cached) {
      setSession(cached);
      setError(null);
      setLoading(false);
      prefetchSession(cached.previousTradingDay);
      prefetchSession(cached.nextTradingDay);
      prefetchSession(cached.next5TradingDay);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch(`/api/session?asOf=${asOf}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || "这一天没有加载出来。");
        if (controller.signal.aborted) return;
        const next = body as Session;
        cacheSession(next);
        setSession(next);
        prefetchSession(next.previousTradingDay);
        prefetchSession(next.nextTradingDay);
        prefetchSession(next.next5TradingDay);
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "这一天没有加载出来。");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [asOf]);

  useEffect(() => {
    function onPop() {
      const date = new URL(window.location.href).searchParams.get("date");
      if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) goToDate(date);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Stock list: one page at a time from /api/stocks (full market is ~5000 rows a day).
  const [stockRows, setStockRows] = useState<StockQuote[]>([]);
  const [stockTotal, setStockTotal] = useState(0);
  const [stockLoading, setStockLoading] = useState(false);
  const [stockError, setStockError] = useState<string | null>(null);
  const [stockOffset, setStockOffset] = useState(0);
  const [debouncedQuery, setDebouncedQuery] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setStockOffset(0);
    stockCountRef.current = PAGE_SIZE;
  }, [sort, industry, debouncedQuery]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const dateChanged = lastStockAsOfRef.current !== session.asOf;
    const isAppend = stockOffset > 0 && !dateChanged;
    const offset = isAppend ? stockOffset : 0;
    const limit = isAppend ? PAGE_SIZE : Math.max(PAGE_SIZE, stockCountRef.current || PAGE_SIZE);
    const params = new URLSearchParams({ asOf: session.asOf, sort, offset: String(offset), limit: String(limit) });
    if (industry) params.set("industry", industry);
    if (debouncedQuery) params.set("q", debouncedQuery);
    setStockLoading(true);
    setStockError(null);
    fetch(`/api/stocks?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || "股票列表没有加载出来。");
        if (controller.signal.aborted) return;
        const page = body as StockPage;
        const leaked = page.stocks.some((stock) => stock.tradeDate != null && stock.tradeDate > session.priceDate);
        if (leaked) throw new Error("列表里出现了观察日之后的数据，已拦住。");
        lastStockAsOfRef.current = session.asOf;
        setStockTotal(page.total);
        setStockRows((previous) => {
          const rows = isAppend ? [...previous, ...page.stocks] : page.stocks;
          stockCountRef.current = rows.length;
          return rows;
        });
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        if (!controller.signal.aborted) setStockError(reason instanceof Error ? reason.message : "股票列表没有加载出来。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setStockLoading(false);
      });
    return () => controller.abort();
  }, [session, sort, industry, debouncedQuery, stockOffset]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    setKlineLoading(true);
    setKlineMessage(null);
    const params = new URLSearchParams({
      asOf,
      kind: selection.kind,
      code: selection.code,
      range,
    });
    fetch(`/api/kline?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || "K 线没有加载出来。");
        if (controller.signal.aborted) return;
        if (body.ok === false) {
          setKline(null);
          setKlineMessage(body.message);
          return;
        }
        const leaked = (body.bars as { tradeDate: string }[]).filter(
          (bar) => bar.tradeDate > body.priceDate || bar.tradeDate > asOf,
        );
        if (leaked.length > 0) {
          setKline(null);
          setKlineMessage("K 线里出现了观察日之后的数据，已拦住，没有画出来。");
          return;
        }
        setKline(body as Kline);
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        if (!controller.signal.aborted) {
          setKline(null);
          setKlineMessage(reason instanceof Error ? reason.message : "K 线没有加载出来。");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setKlineLoading(false);
      });
    return () => controller.abort();
  }, [asOf, range, selection, session]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      const current = sessionCacheRef.current.get(asOf) ?? (session?.asOf === asOf ? session : null);
      if (event.key === "ArrowLeft") goToDate(current?.previousTradingDay);
      if (event.key === "ArrowRight") goToDate(current?.nextTradingDay);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session, asOf]);

  const stocks = stockRows;

  const events = useMemo(() => {
    if (!session) return [];
    const needle = eventQuery.trim();
    return session.events.filter((event) => {
      if (eventCat !== "all" && event.category !== eventCat) return false;
      if (!needle) return true;
      return event.title.includes(needle) || event.summary.includes(needle) || event.symbols.some((code) => code.includes(needle));
    });
  }, [session, eventCat, eventQuery]);

  const maxAbs = Math.max(0.005, ...((session?.industries ?? []).map((item) => Math.abs(item.pct ?? 0))));

  return (
    <div className="mx-auto min-h-screen max-w-[1440px] px-4 pb-10 sm:px-6" aria-busy={loading || klineLoading}>
      <header className="border-b border-foreground/80 pt-6 pb-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs tracking-[0.35em] text-muted-foreground">A SHARE</p>
            <h1 className="font-serif text-4xl leading-none text-foreground sm:text-5xl">行情时光机</h1>
          </div>
          <div className="text-right">
            <p className="font-serif text-2xl sm:text-3xl">{formatCnDate(asOf)}</p>
            <p className="text-sm text-muted-foreground">{formatWeekday(asOf)}</p>
          </div>
        </div>
        <p className="mt-3 max-w-3xl text-sm leading-6 text-muted-foreground">
          把时钟停在这一天。K 线、涨跌和大事都只放到这一天为止，红涨绿跌。
        </p>
        <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-center">
          <Input
            type="date"
            min="2005-01-01"
            max={session?.shanghaiToday}
            value={asOf}
            aria-label="观察日"
            lang="zh-CN"
            className="h-9 w-full bg-card sm:w-44"
            onChange={(event) => {
              if (event.target.value) goToDate(event.target.value);
            }}
          />
          <div className="flex flex-wrap gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={!controlSession?.previousTradingDay}
              onClick={() => goToDate(controlSession?.previousTradingDay)}
            >
              前一交易日
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!controlSession?.nextTradingDay}
              onClick={() => goToDate(controlSession?.nextTradingDay)}
            >
              后一交易日
            </Button>
            {session?.coverage.priceMax && (
              <Button
                size="sm"
                variant={asOf === session.coverage.priceMax ? "default" : "outline"}
                onClick={() => goToDate(session.coverage.priceMax)}
              >
                最近
              </Button>
            )}
          </div>
          <div className="lg:ml-auto">
            <AboutDialog />
          </div>
        </div>
        {session && (
          <p className="mt-3 text-xs leading-5 text-muted-foreground">
            行情截至 {session.priceDate}
            {session.priceDate === asOf ? " 收盘" : "（前一交易日）"}
            。方向键可换交易日。{session.notes[0]}
          </p>
        )}
        {session?.notes.slice(1).map((note) => (
          <p key={note} className="text-xs text-foreground">
            {note}
          </p>
        ))}
      </header>

      {error && (
        <p className="mt-6 border border-up/40 bg-card px-4 py-3 text-sm text-up" role="alert">
          {error}
        </p>
      )}
      {loading && !session && <p className="mt-6 text-sm text-muted-foreground">正在翻到这一天…</p>}
      {loading && session && (
        <p className="mt-3 text-xs text-muted-foreground" aria-live="polite">
          正在翻到{formatCnDate(asOf)}…
        </p>
      )}

      {session && (
        <div className={cn(loading && "opacity-90")}>
          <section className="mt-5 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
            {session.indices.map((item) => {
              const active = selection.kind === "index" && selection.code === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => setSelection({ kind: "index", code: item.code })}
                  className={cn(
                    "border bg-card px-3 py-2 text-left transition-colors hover:border-foreground/40",
                    active ? "border-foreground" : "border-border",
                  )}
                >
                  <div className="text-xs text-muted-foreground">{item.name}</div>
                  <div className={cn("mt-1 text-lg font-medium tabular-nums", toneClass(item.pct))}>
                    {formatNumber(item.close)}
                  </div>
                  <div className={cn("text-xs tabular-nums", toneClass(item.pct))}>
                    {item.pct == null ? "—" : formatPct(item.pct)}
                  </div>
                </button>
              );
            })}
          </section>

          <section className="mt-4 border border-border bg-card px-3 py-3">
            <div className="mb-2 flex items-baseline justify-between gap-3">
              <h2 className="text-sm font-medium">行业涨跌 · 申万一级</h2>
              <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:underline" onClick={() => setIndustry(null)}>
                {industry ? `只看${industry}，清除` : "点柱子可筛个股"}
              </button>
            </div>
            {session.industries.length === 0 ? (
              <p className="text-sm text-muted-foreground">这一天还没有申万一级指数点位。</p>
            ) : (
              <div className="flex gap-1 overflow-x-auto pr-4 pb-1">
                {session.industries.map((item) => {
                  const active = industry === item.name;
                  const height = Math.max(8, Math.round((Math.abs(item.pct ?? 0) / maxAbs) * 72));
                  return (
                    <button
                      key={item.code}
                      type="button"
                      onClick={() => {
                        setIndustry(active ? null : item.name);
                        setSelection({ kind: "industry", code: item.code });
                      }}
                      className={cn("flex w-12 shrink-0 flex-col items-center gap-1 px-0.5", active && "bg-muted")}
                    >
                      <span className={cn("text-[10px] tabular-nums", toneClass(item.pct))}>
                        {item.pct == null ? "—" : formatPct(item.pct)}
                      </span>
                      <span className="flex h-[72px] items-end">
                        <span
                          className={cn("w-3", (item.pct ?? 0) >= 0 ? "bg-up" : "bg-down")}
                          style={{ height }}
                        />
                      </span>
                      <span className="h-8 text-center text-[11px] leading-tight text-muted-foreground">{item.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
              用公布的行业指数收盘价计算，只显示这一天已经有点位的行业。部分序列含编制机构回补；银行、计算机等行业开始得较晚。
            </p>
          </section>

          <p className="mt-4 text-sm">
            全市场 {session.breadth.listed} 只已上市 ·{" "}
            <span className="text-up">涨 {session.breadth.up}</span>
            {" · "}
            <span className="text-down">跌 {session.breadth.down}</span>
            {" · "}
            平 {session.breadth.flat} · 停牌 {session.breadth.suspended}
          </p>

          <div className="mt-3 grid items-start gap-4 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1.05fr)_minmax(280px,0.82fr)]">
            <section className="order-2 border border-border bg-card lg:order-1">
              <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
                <h2 className="text-sm font-medium">个股</h2>
                <span className="text-xs text-muted-foreground">
                  {debouncedQuery ? `搜到 ${stockTotal} 只` : `${industry ? `${industry} · ` : ""}当日交易 ${stockTotal} 只`}
                  {stockLoading ? " · 加载中" : ""}
                </span>
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="代码或简称"
                  aria-label="搜索股票"
                  className="ml-auto h-8 w-36 bg-background"
                />
              </div>
              <div className="flex gap-1 px-3 py-2">
                {(
                  [
                    ["pct", "涨幅"],
                    ["pct_asc", "跌幅"],
                    ["amount", "成交额"],
                    ["code", "代码"],
                  ] as const
                ).map(([key, label]) => (
                  <Button key={key} size="sm" variant={sort === key ? "default" : "outline"} onClick={() => setSort(key)}>
                    {label}
                  </Button>
                ))}
              </div>
              <ScrollArea className="h-[68vh]">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-1.5 text-left font-normal">代码</th>
                      <th className="px-2 py-1.5 text-left font-normal">简称</th>
                      <th className="px-2 py-1.5 text-right font-normal">涨跌</th>
                      <th className="hidden px-2 py-1.5 text-right font-normal sm:table-cell">收盘</th>
                      <th className="hidden px-3 py-1.5 text-right font-normal md:table-cell">成交额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stocks.map((stock) => {
                      const active = selection.kind === "stock" && selection.code === stock.code;
                      return (
                        <tr
                          key={stock.code}
                          className={cn("cursor-pointer border-b border-border/70 hover:bg-muted/70", active && "bg-muted")}
                          onClick={() => setSelection({ kind: "stock", code: stock.code })}
                        >
                          <td className="px-3 py-1.5 tabular-nums">{stock.code}</td>
                          <td className="px-2 py-1.5">
                            <div>{stock.name}</div>
                            <div className="text-[11px] text-muted-foreground">{stock.industryName ?? "行业未标"}</div>
                          </td>
                          <td className={cn("px-2 py-1.5 text-right tabular-nums", toneClass(stock.pct))}>
                            {stock.suspended ? "停牌" : stock.pct == null ? "—" : formatPct(stock.pct)}
                          </td>
                          <td className="hidden px-2 py-1.5 text-right tabular-nums sm:table-cell">
                            {stock.close == null ? "—" : formatNumber(stock.close)}
                          </td>
                          <td className="hidden px-3 py-1.5 text-right tabular-nums md:table-cell">
                            {stock.amount == null ? "—" : formatAmount(stock.amount)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {stockError && <p className="px-3 py-3 text-sm text-up">{stockError}</p>}
                {!stockLoading && stocks.length === 0 && !stockError && (
                  <p className="px-3 py-6 text-sm text-muted-foreground">这一天没有符合条件的股票。</p>
                )}
                {!debouncedQuery && stocks.length < stockTotal && (
                  <div className="px-3 py-3">
                    <Button size="sm" variant="outline" disabled={stockLoading} onClick={() => setStockOffset(stocks.length)}>
                      {stockLoading ? "加载中…" : `再看 ${Math.min(PAGE_SIZE, stockTotal - stocks.length)} 只（已显示 ${stocks.length}/${stockTotal}）`}
                    </Button>
                  </div>
                )}
              </ScrollArea>
              <p className="border-t border-border px-3 py-2 text-[11px] leading-4 text-muted-foreground">
                沪深北全部 A 股（含后来退市的），只列观察日已上市、未退市的公司。列表按当天成交的股票分页；停牌股可用搜索找到。未收录更名的，显示现行简称。
              </p>
            </section>

            <section className="order-1 border border-border bg-card lg:order-2">
              <div className="border-b border-border px-3 py-3">
                {kline ? (
                  <>
                    <div className="flex items-baseline justify-between gap-3">
                      <h2 className="font-serif text-2xl">{kline.name}</h2>
                      <span className="text-xs text-muted-foreground">{kline.code}</span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {kline.industryName ? `${kline.industryName} · ` : ""}
                      {kline.listDate ? `${kline.listDate} ${kline.listLabel}` : ""}
                      {kline.kind === "stock" && kline.nameAsOf ? " · 简称按观察日" : ""}
                      {kline.kind === "stock" && !kline.nameAsOf ? " · 现行简称" : ""}
                    </p>
                    <div className="mt-2 flex flex-wrap items-end gap-4">
                      <span className={cn("text-2xl tabular-nums", toneClass(kline.quote.pct))}>
                        {kline.quote.close == null ? "—" : formatNumber(kline.quote.close)}
                      </span>
                      <span className={cn("tabular-nums", toneClass(kline.quote.pct))}>
                        {kline.quote.delisted
                          ? "已退市"
                          : kline.quote.suspended
                            ? `停牌 · 最近成交 ${kline.quote.tradeDate}`
                            : kline.quote.pct == null
                              ? "—"
                              : formatPct(kline.quote.pct)}
                      </span>
                    </div>
                    {kline.quote.open != null && (
                      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                        开 {formatNumber(kline.quote.open)} 高 {formatNumber(kline.quote.high ?? 0)} 低{" "}
                        {formatNumber(kline.quote.low ?? 0)}
                        {kline.volumeKnown && kline.quote.amount != null ? ` · 额 ${formatAmount(kline.quote.amount)}` : ""}
                        {kline.volumeKnown && kline.quote.volume != null ? ` · 量 ${formatHands(kline.quote.volume)}` : ""}
                      </p>
                    )}
                  </>
                ) : (
                  <h2 className="text-sm">{klineLoading ? "正在取 K 线…" : "K 线"}</h2>
                )}
              </div>
              <div className="flex gap-1 px-3 py-2">
                {RANGES.map((item) => (
                  <Button key={item.id} size="sm" variant={range === item.id ? "default" : "outline"} onClick={() => setRange(item.id)}>
                    {item.label}
                  </Button>
                ))}
                <span className="ml-auto self-center text-[11px] text-muted-foreground">
                  灰线 5 日 · 蓝线 20 日{klineLoading ? " · 正在更新" : ""}
                </span>
              </div>
              {klineMessage && <p className="px-3 pb-3 text-sm text-muted-foreground">{klineMessage}</p>}
              {kline && kline.bars.length > 0 && (
                <KlineChart
                  key={`${kline.kind}-${kline.code}-${range}`}
                  bars={kline.bars}
                  volumeKnown={kline.volumeKnown}
                  onRequestJump={setPendingJump}
                />
              )}
              {kline && kline.bars.length === 0 && !klineMessage && (
                <p className="px-3 pb-4 text-sm text-muted-foreground">这一天之前没有收录到 K 线。</p>
              )}
              <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!controlSession?.nextTradingDay}
                  onClick={() => goToDate(controlSession?.nextTradingDay)}
                >
                  后一交易日
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!controlSession?.next5TradingDay}
                  onClick={() => goToDate(controlSession?.next5TradingDay)}
                >
                  后5个交易日
                </Button>
                <Input
                  type="date"
                  min="2005-01-01"
                  max={session?.shanghaiToday}
                  value={asOf}
                  aria-label="指定日期"
                  title="指定日期"
                  lang="zh-CN"
                  className="h-9 w-full bg-background sm:w-44"
                  onChange={(event) => {
                    if (event.target.value) goToDate(event.target.value);
                  }}
                />
              </div>
              {kline && kline.events.length > 0 && (
                <div className="border-t border-border px-3 py-3">
                  <h3 className="text-xs text-muted-foreground">截至观察日，和这只股票有关的记录</h3>
                  <ul className="mt-2 space-y-2">
                    {kline.events.map((event) => (
                      <li key={event.id} className="text-sm">
                        <span className="text-muted-foreground">{event.eventDate}</span> {event.title}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section className="order-3 border border-border bg-card">
              <div className="border-b border-border px-3 py-2">
                <div className="flex items-baseline justify-between">
                  <h2 className="text-sm font-medium">大事记</h2>
                  <span className="text-xs text-muted-foreground">{events.length} 条</span>
                </div>
                <Tabs value={eventCat} onValueChange={(value) => setEventCat(String(value) as Category | "all")}>
                  <TabsList className="mt-2 w-full">
                    {(["all", "policy", "industry", "company", "market"] as const).map((key) => (
                      <TabsTrigger key={key} value={key} className="px-1 text-xs">
                        {CATEGORY_LABEL[key]}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
                <Input
                  value={eventQuery}
                  onChange={(event) => setEventQuery(event.target.value)}
                  placeholder="搜标题、正文或代码"
                  aria-label="搜索大事"
                  className="mt-2 h-8 bg-background"
                />
              </div>
              <ScrollArea className="h-[68vh]">
                <div className="px-3">
                  {events.length === 0 && <p className="py-6 text-sm text-muted-foreground">观察日之前没有符合条件的记录。</p>}
                  {events.map((event) => (
                    <article key={event.id} className="border-b border-border py-3">
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <time dateTime={event.eventDate}>{event.eventDate}</time>
                        <Badge variant="outline">{CATEGORY_LABEL[event.category]}</Badge>
                      </div>
                      <h3 className="mt-1 text-sm font-medium leading-5">{event.title}</h3>
                      <p className="mt-1 text-sm leading-6 text-muted-foreground">{event.summary}</p>
                      {event.symbols.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {event.symbols.map((code) => {
                            const known = /^\d{6}$/.test(code);
                            return known ? (
                              <Button key={code} size="xs" variant="outline" onClick={() => setSelection({ kind: "stock", code })}>
                                {code}
                              </Button>
                            ) : (
                              <span key={code} className="text-xs text-muted-foreground">
                                {code}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <p className="mt-2 text-[11px] leading-4 text-muted-foreground">
                        {event.sourceUrl ? (
                          <a href={event.sourceUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                            {event.sourceName}
                          </a>
                        ) : (
                          event.sourceName
                        )}
                        {event.sourceNote ? `。${event.sourceNote}` : ""}
                      </p>
                    </article>
                  ))}
                </div>
              </ScrollArea>
            </section>
          </div>

          <footer className="mt-6 text-[11px] leading-5 text-muted-foreground">
            库内股票 {session.coverage.stockCount} 只 · 大事 {session.coverage.eventCount} 条 · 行情收到{" "}
            {session.coverage.priceMax || "未知"} · {session.coverage.adjust}
            {session.coverage.builtAt ? ` · 导入于 ${session.coverage.builtAt.slice(0, 10)}` : ""}
          </footer>
        </div>
      )}
      <Dialog open={pendingJump !== null} onOpenChange={(open) => { if (!open) setPendingJump(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>进入这一天？</DialogTitle>
            <DialogDescription>
              {pendingJump
                ? `要把观察日改到 ${formatCnDate(pendingJump)}（${formatWeekday(pendingJump)}）吗？确认后，K 线、涨跌和大事都只放到那一天为止。`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingJump(null)}>
              取消
            </Button>
            <Button
              onClick={() => {
                if (pendingJump) goToDate(pendingJump);
                setPendingJump(null);
              }}
            >
              进入这一天
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function AboutDialog() {
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" size="sm" />}>数据说明</DialogTrigger>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>数据说明</DialogTitle>
          <DialogDescription>价格和大事有观察日截止。</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-2 pl-4 text-sm leading-6 text-muted-foreground">
          <li>价格是不复权成交价。个股日线从 2004 年 12 月 1 日起收录。除权除息日会跳空。</li>
          <li>股票池覆盖沪、深、北全部 A 股，以及 2005 年 1 月 1 日及以后退市的公司。观察日只列出当时已上市、尚未退市的股票。少数较早退市的股票，数据源没有日线，列表里能看到，打开后没有 K 线。</li>
          <li>个股的行业标签和行业涨跌，用的是现行申万一级分类。</li>
          <li>证券简称默认用现在的名称。已写入更名记录的，按观察日显示当时的简称。</li>
          <li>大事记按公开资料整理，每条都有出处，写在 data/events.json。日期用公众能看到的那天。</li>
          <li>指数从各自的发布日起显示，发布日之前的回补点位已删除。</li>
        </ul>
      </DialogContent>
    </Dialog>
  );
}
