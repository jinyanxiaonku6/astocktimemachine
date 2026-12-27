"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import { KlineChart, type SubIndicator } from "@/components/kline-chart";
import { DateConfirmInput, DateJumpControls } from "@/components/date-jump-controls";
import { PaperTradingPanel } from "@/components/paper-trading-panel";
import { cn } from "@/lib/utils";
import {
  CATEGORY_LABEL,
  formatAmount,
  formatCnDate,
  formatHands,
  formatNumber,
  formatPct,
  formatPe,
  formatWeekday,
  toneClass,
} from "@/lib/format";
import { buildReviewHref, HISTORICAL_MOMENTS } from "@/lib/review-utils";
import type { Category, EventItem, Kline, Selection, Session, StockPage, StockQuote, StockSort } from "@/lib/types";
import {
  DEFAULT_ASOF,
  readStoredAsOf,
  resolveInitialAsOf,
  writeStoredAsOf,
} from "@/lib/asof-storage";
import {
  canNavigateTo,
  isForwardLocked,
  lastTradeDate,
  loadAccount,
  minNavigableDate,
  stateAt,
  type Account,
  type MarkPrice,
} from "@/lib/paper-trading";

const RANGES = [
  { id: "120", label: "120日" },
  { id: "250", label: "250日" },
  { id: "all", label: "截至观察日" },
] as const;

type SortKey = StockSort;
const PAGE_SIZE = 50;

export function MarketApp({ urlDate }: { urlDate: string | null }) {
  const [asOf, setAsOf] = useState(urlDate ?? DEFAULT_ASOF);
  const [dateReady, setDateReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<Selection>({ kind: "index", code: "sh000001" });
  const [range, setRange] = useState<(typeof RANGES)[number]["id"]>("250");
  const [subIndicator, setSubIndicator] = useState<SubIndicator>("macd");
  const [kline, setKline] = useState<Kline | null>(null);
  const [klineMessage, setKlineMessage] = useState<string | null>(null);
  const [klineLoading, setKlineLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [industry, setIndustry] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey>("pct");
  const [eventCat, setEventCat] = useState<Category | "all">("all");
  const [eventQuery, setEventQuery] = useState("");
  const [eventItems, setEventItems] = useState<EventItem[]>([]);
  const [eventTotal, setEventTotal] = useState(0);
  const [eventCursor, setEventCursor] = useState<string | null>(null);
  const [eventLoading, setEventLoading] = useState(false);
  const [eventError, setEventError] = useState<string | null>(null);
  const [pendingJump, setPendingJump] = useState<string | null>(null);
  const [momentsOpen, setMomentsOpen] = useState(false);
  const momentsRef = useRef<HTMLDivElement>(null);
  const [paperAccount, setPaperAccount] = useState<Account | null>(null);
  const [holdingQuotes, setHoldingQuotes] = useState<Record<string, MarkPrice>>({});
  const sessionCacheRef = useRef(new Map<string, Session>());
  const sessionPrefetchRef = useRef(new Set<string>());
  const stockCountRef = useRef(PAGE_SIZE);
  const lastStockAsOfRef = useRef<string | null>(null);
  const asOfRef = useRef(asOf);
  asOfRef.current = asOf;
  const pendingScrollRef = useRef<number | null>(null);
  const userScrolledRef = useRef(false);

  function cacheSession(next: Session) {
    sessionCacheRef.current.set(next.asOf, next);
  }

  function readAccount(): Account {
    return loadAccount();
  }

  const goToDate = useCallback((next: string | null | undefined) => {
    if (!next || next === asOfRef.current) return;
    if (!canNavigateTo(readAccount(), asOfRef.current, next)) return;
    pendingScrollRef.current = window.scrollY;
    userScrolledRef.current = false;
    const cached = sessionCacheRef.current.get(next);
    if (cached) setSession(cached);
    setAsOf(next);
  }, []);

  useEffect(() => {
    if (!momentsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (momentsRef.current && !momentsRef.current.contains(e.target as Node)) {
        setMomentsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMomentsOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [momentsOpen]);

  const controlSession = session?.asOf === asOf ? session : null;

  useLayoutEffect(() => {
    const resolved = resolveInitialAsOf({
      urlDate,
      storedDate: readStoredAsOf(),
      lastTradeDate: lastTradeDate(readAccount()),
    });
    setAsOf(resolved);
    writeStoredAsOf(resolved);
    setDateReady(true);
  }, [urlDate]);

  const hasTotalMv = Boolean(session?.coverage.hasTotalMv);
  const hasPeTtm = Boolean(session?.coverage.hasPeTtm);
  useEffect(() => {
    if (session && !hasTotalMv && sort === "mv") setSort("pct");
    if (session && !hasPeTtm && sort === "pe") setSort("pct");
  }, [session, hasTotalMv, hasPeTtm, sort]);

  useEffect(() => {
    if (!dateReady) return;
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
    writeStoredAsOf(asOf);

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
  }, [asOf, dateReady]);

  useEffect(() => {
    setPaperAccount(readAccount());
  }, []);

  useEffect(() => {
    const mark = () => {
      userScrolledRef.current = true;
    };
    window.addEventListener("wheel", mark, { passive: true });
    window.addEventListener("touchmove", mark, { passive: true });
    window.addEventListener("pointerdown", mark);
    return () => {
      window.removeEventListener("wheel", mark);
      window.removeEventListener("touchmove", mark);
      window.removeEventListener("pointerdown", mark);
    };
  }, []);

  useLayoutEffect(() => {
    const saved = pendingScrollRef.current;
    if (saved == null) return;
    if (userScrolledRef.current) {
      pendingScrollRef.current = null;
      return;
    }
    const restore = () => {
      if (pendingScrollRef.current == null || userScrolledRef.current) return;
      window.scrollTo(0, pendingScrollRef.current);
    };
    restore();
    const frame = requestAnimationFrame(() => {
      restore();
      requestAnimationFrame(restore);
    });
    const settled = session?.asOf === asOf && !klineLoading && !loading;
    if (settled) {
      requestAnimationFrame(() => {
        restore();
        if (!userScrolledRef.current) pendingScrollRef.current = null;
      });
    }
    return () => cancelAnimationFrame(frame);
  }, [asOf, session, kline, klineLoading, loading]);

  useEffect(() => {
    const min = minNavigableDate(paperAccount, asOf);
    if (min && asOf < min) goToDate(min);
  }, [paperAccount, asOf, goToDate]);

  useEffect(() => {
    function onPop() {
      const date = new URL(window.location.href).searchParams.get("date");
      if (!(date && /^\d{4}-\d{2}-\d{2}$/.test(date))) return;
      if (!canNavigateTo(readAccount(), asOfRef.current, date)) {
        const url = new URL(window.location.href);
        url.searchParams.set("date", asOfRef.current);
        window.history.replaceState(null, "", url);
        return;
      }
      goToDate(date);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [goToDate]);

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
  }, [session, asOf, goToDate]);

  useEffect(() => {
    if (!controlSession || !paperAccount) return;
    const codes = new Set(
      stateAt(paperAccount, controlSession.priceDate)
        .holdings.filter((holding) => holding.shares > 0)
        .map((holding) => holding.code),
    );
    if (selection.kind === "stock") codes.add(selection.code);
    if (codes.size === 0) {
      setHoldingQuotes({});
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({ asOf: controlSession.asOf, codes: [...codes].join(",") });
    fetch(`/api/paper-quotes?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) return;
        if (controller.signal.aborted) return;
        setHoldingQuotes((body.quotes ?? {}) as Record<string, MarkPrice>);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [paperAccount, controlSession, selection]);

  const stocks = stockRows;

  useEffect(() => {
    if (!dateReady) return;
    let cancelled = false;
    const handle = window.setTimeout(async () => {
      setEventLoading(true);
      setEventError(null);
      try {
        const stockCode = selection.kind === "stock" ? selection.code : "";
        const needle = eventQuery.trim();

        async function fetchPage(extra: Record<string, string>) {
          const params = new URLSearchParams({ asOf, limit: "40", ...extra });
          if (needle) params.set("q", needle);
          const response = await fetch(`/api/events?${params.toString()}`);
          const payload = await response.json();
          if (!response.ok) throw new Error(payload.message || "大事记读取失败");
          return payload as { events: EventItem[]; total: number; nextCursor: string | null };
        }

        if (eventCat === "all") {
          const macro = await fetchPage({ scope: "macro" });
          let merged = macro.events;
          let total = macro.total;
          let cursor = macro.nextCursor;
          if (stockCode && !needle) {
            const company = await fetchPage({ scope: "company", symbol: stockCode, limit: "20" });
            const seen = new Set(company.events.map((item) => item.id));
            merged = [...company.events, ...macro.events.filter((item) => !seen.has(item.id))];
            merged.sort((a, b) => (a.eventDate === b.eventDate ? b.id - a.id : b.eventDate.localeCompare(a.eventDate)));
            total = macro.total + company.total;
            cursor = macro.nextCursor;
          }
          if (cancelled) return;
          setEventItems(merged);
          setEventTotal(total);
          setEventCursor(cursor);
        } else if (eventCat === "company" && stockCode) {
          const page = await fetchPage({ scope: "company", category: "company", symbol: stockCode });
          if (cancelled) return;
          setEventItems(page.events);
          setEventTotal(page.total);
          setEventCursor(page.nextCursor);
        } else {
          const page = await fetchPage({ scope: "all", category: eventCat });
          if (cancelled) return;
          setEventItems(page.events);
          setEventTotal(page.total);
          setEventCursor(page.nextCursor);
        }
      } catch (error) {
        if (cancelled) return;
        setEventItems([]);
        setEventTotal(0);
        setEventCursor(null);
        setEventError(error instanceof Error ? error.message : "大事记读取失败");
      } finally {
        if (!cancelled) setEventLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [asOf, dateReady, eventCat, eventQuery, selection]);

  async function loadMoreEvents() {
    if (!eventCursor || eventLoading) return;
    setEventLoading(true);
    setEventError(null);
    try {
      const needle = eventQuery.trim();
      const params = new URLSearchParams({ asOf, limit: "40", cursor: eventCursor });
      if (needle) params.set("q", needle);
      if (eventCat === "all") {
        params.set("scope", "macro");
      } else {
        params.set("scope", "all");
        params.set("category", eventCat);
        if (eventCat === "company" && selection.kind === "stock") {
          params.set("symbol", selection.code);
        }
      }
      const response = await fetch(`/api/events?${params.toString()}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.message || "大事记读取失败");
      setEventItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...(payload.events ?? []).filter((item: EventItem) => !seen.has(item.id))];
      });
      setEventCursor(payload.nextCursor ?? null);
    } catch (error) {
      setEventError(error instanceof Error ? error.message : "大事记读取失败");
    } finally {
      setEventLoading(false);
    }
  }


  const paperKline = kline && kline.kind === "stock" && kline.code === selection.code ? kline : null;
  const paperReady =
    !klineLoading && controlSession != null && (paperKline ? paperKline.asOf === asOf : klineMessage != null);
  const paperQuotes: Record<string, MarkPrice> = { ...holdingQuotes };
  if (controlSession) {
    for (const stock of stocks) {
      const close = stock.close != null && stock.close > 0 ? stock.close : null;
      paperQuotes[stock.code] = {
        name: stock.name,
        close,
        prevClose: stock.suspended ? close : stock.prevClose,
        suspended: stock.suspended,
      };
    }
  }
  if (paperKline && paperKline.asOf === asOf) {
    const close = paperKline.quote.close != null && paperKline.quote.close > 0 ? paperKline.quote.close : null;
    paperQuotes[paperKline.code] = {
      name: paperKline.name,
      close,
      prevClose: paperKline.quote.suspended ? close : paperKline.quote.prevClose,
      suspended: Boolean(paperKline.quote.suspended),
    };
  }
  const dateMin = minNavigableDate(paperAccount, asOf) ?? "2005-01-01";
  const dateLocked = isForwardLocked(paperAccount);

  const dateJump = (
    <DateJumpControls
      asOf={asOf}
      dateMin={dateMin}
      dateMax={session?.shanghaiToday}
      nextTradingDay={controlSession?.nextTradingDay}
      next5TradingDay={controlSession?.next5TradingDay}
      onGoToDate={goToDate}
    />
  );

  const maxAbs = Math.max(0.005, ...((session?.industries ?? []).map((item) => Math.abs(item.pct ?? 0))));

  return (
    <div className="mx-auto min-h-screen max-w-[1600px] px-4 pb-10 sm:px-6" aria-busy={loading || klineLoading}>
      <header className="border-b border-foreground/80 pt-6 pb-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs tracking-[0.35em] text-muted-foreground">A SHARE</p>
            <h1 className="font-serif text-4xl leading-none text-foreground sm:text-5xl">股票时光机</h1>
          </div>
          <div className="text-right">
            <p className="font-serif text-2xl sm:text-3xl">{formatCnDate(asOf)}</p>
            <p className="text-sm text-muted-foreground">{formatWeekday(asOf)}</p>
          </div>
        </div>
        <p className="mt-3 max-w-3xl text-sm leading-6 text-muted-foreground">
          如果可以回到过去。你会如何选择。
        </p>
        <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-center">
          <DateConfirmInput
            value={asOf}
            min={dateMin}
            max={session?.shanghaiToday}
            ariaLabel="观察日"
            className="h-9 w-full bg-card sm:w-44"
            onConfirm={goToDate}
          />
          <div className="flex flex-wrap gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={!controlSession?.previousTradingDay || !canNavigateTo(paperAccount, asOf, controlSession.previousTradingDay)}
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
                disabled={!canNavigateTo(paperAccount, asOf, session.coverage.priceMax)}
                onClick={() => goToDate(session.coverage.priceMax)}
              >
                最近
              </Button>
            )}
            <div ref={momentsRef} className="relative">
              <Button
                size="sm"
                variant="outline"
                aria-haspopup="menu"
                aria-expanded={momentsOpen}
                onClick={() => setMomentsOpen((v) => !v)}
              >
                历史时刻 ▾
              </Button>
              {momentsOpen && (
                <div
                  role="menu"
                  aria-label="历史名场面直达"
                  className="absolute left-0 top-full z-40 mt-1 w-64 border border-border bg-card p-1 shadow-md"
                >
                  {HISTORICAL_MOMENTS.filter(
                    (m) => !session?.coverage.priceMax || m.date <= session.coverage.priceMax,
                  ).map((m) => {
                    const allowed = canNavigateTo(paperAccount, asOf, m.date);
                    const active = asOf === m.date;
                    return (
                      <button
                        key={m.date}
                        type="button"
                        role="menuitem"
                        disabled={!allowed}
                        title={!allowed ? "持仓期间只能往后穿梭，重置账户后可回到更早日期" : m.note}
                        onClick={() => {
                          setMomentsOpen(false);
                          goToDate(m.date);
                        }}
                        className={cn(
                          "flex w-full items-baseline justify-between gap-2 px-2 py-1.5 text-left text-xs transition-colors",
                          active ? "bg-muted font-medium text-foreground" : "hover:bg-muted/70",
                          !allowed && "cursor-not-allowed opacity-45 hover:bg-transparent",
                        )}
                      >
                        <span className="min-w-0">
                          <span className="block text-foreground">{m.label}</span>
                          <span className="block text-[11px] text-muted-foreground">{m.note}</span>
                        </span>
                        <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">{m.date}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3 lg:ml-auto">
            <Button nativeButton={false} variant="outline" size="sm" render={<a href="/review" />}>
              复盘
            </Button>
            <Button nativeButton={false} variant="outline" size="sm" render={<a href="/challenge" />}>
              时光盲盒
            </Button>
            <AboutDialog />
          </div>
        </div>
        {dateLocked && (
          <p className="mt-2 text-xs text-muted-foreground">持仓期间只能往后穿梭，重置账户后解除。</p>
        )}
        {session && (
          <p className="mt-3 min-h-5 text-xs leading-5 text-muted-foreground">
            {loading
              ? `正在翻到${formatCnDate(asOf)}…`
              : `行情截至 ${session.priceDate}${session.priceDate === asOf ? " 收盘" : "（前一交易日）"}。${session.notes[0] ?? ""}`}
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

          <div className="mt-3 grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            <section className="flex flex-col border border-border bg-card">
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
              <div className="flex flex-wrap gap-1 px-3 py-2">
                {(
                  [
                    ["pct", "涨幅"],
                    ["pct_asc", "跌幅"],
                    ["amount", "成交额"],
                    ["mv", "总市值"],
                    ["pe", "市盈率"],
                    ["code", "代码"],
                  ] as const
                )
                  .filter(([key]) => (key !== "mv" || session?.coverage.hasTotalMv) && (key !== "pe" || session?.coverage.hasPeTtm))
                  .map(([key, label]) => (
                  <Button key={key} size="sm" variant={sort === key ? "default" : "outline"} onClick={() => setSort(key)}>
                    {label}
                  </Button>
                ))}
              </div>
              <ScrollArea className="h-[340px]">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
                    <tr className="border-b border-border">
                      <th className="px-3 py-1.5 text-left font-normal">代码</th>
                      <th className="px-2 py-1.5 text-left font-normal">简称</th>
                      <th className="px-2 py-1.5 text-right font-normal">涨跌</th>
                      <th className="hidden px-2 py-1.5 text-right font-normal sm:table-cell">收盘</th>
                      <th className="hidden px-3 py-1.5 text-right font-normal md:table-cell">成交额</th>
                      {session?.coverage.hasTotalMv && (
                        <th className="hidden px-3 py-1.5 text-right font-normal lg:table-cell">总市值</th>
                      )}
                      {session?.coverage.hasPeTtm && (
                        <th
                          className={cn(
                            "px-3 py-1.5 text-right font-normal",
                            sort === "pe" ? "table-cell" : "hidden xl:table-cell",
                          )}
                        >
                          PE(TTM)
                        </th>
                      )}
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
                          {session?.coverage.hasTotalMv && (
                            <td className="hidden px-3 py-1.5 text-right tabular-nums lg:table-cell">
                              {stock.totalMv == null ? "—" : formatAmount(stock.totalMv)}
                            </td>
                          )}
                          {session?.coverage.hasPeTtm && (
                            <td
                              className={cn(
                                "px-3 py-1.5 text-right tabular-nums",
                                sort === "pe" ? "table-cell" : "hidden xl:table-cell",
                                stock.peTtm != null && stock.peTtm < 0 && "text-muted-foreground",
                              )}
                            >
                              {formatPe(stock.peTtm)}
                            </td>
                          )}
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
                {session?.coverage.hasTotalMv ? " 总市值＝当天不复权收盘价 × 当天总股本（含 B 股、H 股等全部股份，按巨潮股本变动记录）；缺股本记录的显示“—”，按总市值排序时不列出。" : ""}
                {session?.coverage.hasPeTtm ? " PE(TTM)＝总市值 ÷ 观察日已公开最新滚动 4 季度归母净利润，亏损股不参与市盈率升序排名。" : ""}
              </p>
            </section>

            <section className="flex flex-col border border-border bg-card">
              <div className="border-b border-border px-3 py-2">
                <div className="flex items-baseline justify-between">
                  <h2 className="text-sm font-medium">大事记</h2>
                  <span className="text-xs text-muted-foreground">{eventTotal} 条</span>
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
              <ScrollArea className="h-[340px]">
                <div className="px-3">
                  {eventError && <p className="py-3 text-sm text-red-600">{eventError}</p>}
                  {!eventError && eventItems.length === 0 && !eventLoading && (
                    <p className="py-6 text-sm text-muted-foreground">观察日之前没有符合条件的记录。</p>
                  )}
                  {eventItems.map((event) => (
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
                  {eventCursor && (
                    <div className="py-3">
                      <Button variant="outline" size="sm" className="w-full" disabled={eventLoading} onClick={() => void loadMoreEvents()}>
                        {eventLoading ? "加载中…" : "加载更多"}
                      </Button>
                    </div>
                  )}
                  {!eventCursor && eventLoading && eventItems.length === 0 && (
                    <p className="py-6 text-sm text-muted-foreground">加载大事记…</p>
                  )}
                </div>
              </ScrollArea>
            </section>

            <section className="border border-border bg-card">
              <div className="border-b border-border px-3 py-3">
                {kline ? (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <h2 className="font-serif text-2xl">{kline.name}</h2>
                      <div className="flex items-center gap-2">
                        <span className="text-xs tabular-nums text-muted-foreground">{kline.code}</span>
                        <Button
                          nativeButton={false}
                          size="xs"
                          variant="outline"
                          render={
                            <a
                              href={buildReviewHref({
                                kind: kline.kind,
                                code: kline.code,
                                name: kline.name,
                                startDate: kline.bars[0]?.tradeDate ?? null,
                                endDate: kline.priceDate,
                              })}
                            />
                          }
                        >
                          去复盘 →
                        </Button>
                      </div>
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
                        {kline.quote.totalMv != null ? ` · 总市值 ${formatAmount(kline.quote.totalMv)}` : ""}
                        {kline.quote.peTtm != null ? ` · PE(TTM) ${formatPe(kline.quote.peTtm)}` : ""}
                      </p>
                    )}
                    {kline.quote.open == null && kline.quote.totalMv != null && (
                      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                        总市值 {formatAmount(kline.quote.totalMv)}（按 {kline.quote.totalMvDate} 收盘）
                        {kline.quote.peTtm != null ? ` · PE(TTM) ${formatPe(kline.quote.peTtm)}` : ""}
                      </p>
                    )}
                  </>
                ) : (
                  <h2 className="text-sm">{klineLoading ? "正在取 K 线…" : "K 线"}</h2>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1 px-3 py-2">
                {RANGES.map((item) => (
                  <Button key={item.id} size="sm" variant={range === item.id ? "default" : "outline"} onClick={() => setRange(item.id)}>
                    {item.label}
                  </Button>
                ))}
                <div className="ml-1 flex items-center gap-1 border-l border-border pl-2" role="radiogroup" aria-label="副图指标">
                  {(["macd", "kdj"] as const).map((item) => (
                    <Button
                      key={item}
                      size="sm"
                      role="radio"
                      aria-checked={subIndicator === item}
                      variant={subIndicator === item ? "default" : "outline"}
                      onClick={() => setSubIndicator(item)}
                    >
                      {item.toUpperCase()}
                    </Button>
                  ))}
                </div>
                <span className="ml-auto self-center text-[11px] text-muted-foreground">
                  {subIndicator === "macd"
                    ? "灰 MA5 · 橙 MA10 · 蓝 MA20 · 下方 MACD"
                    : "灰 MA5 · 橙 MA10 · 蓝 MA20 · 棕 K · 蓝 D · 紫 J"}
                  {klineLoading ? " · 正在更新" : ""}
                </span>
              </div>
              {klineMessage && <p className="px-3 pb-3 text-sm text-muted-foreground">{klineMessage}</p>}
              {kline && kline.bars.length > 0 && (
                <KlineChart
                  key={`${kline.kind}-${kline.code}-${range}`}
                  bars={kline.bars}
                  volumeKnown={kline.volumeKnown}
                  warmupCloses={kline.warmupCloses ?? []}
                  warmupHlc={kline.warmupHlc ?? []}
                  subIndicator={subIndicator}
                  onRequestJump={(date) => {
                    if (canNavigateTo(readAccount(), asOfRef.current, date)) setPendingJump(date);
                  }}
                />
              )}
              {kline && kline.bars.length === 0 && !klineMessage && (
                <p className="px-3 pb-4 text-sm text-muted-foreground">这一天之前没有收录到 K 线。</p>
              )}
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

            <section className="relative min-h-[28rem] border border-border bg-card lg:min-h-[45rem] lg:self-stretch">
              <div className="lg:absolute lg:inset-0">
                <PaperTradingPanel
                  code={selection.kind === "stock" ? selection.code : null}
                  name={paperKline?.name ?? (selection.kind === "stock" ? selection.code : "")}
                  date={controlSession?.priceDate ?? session?.priceDate ?? null}
                  close={paperKline?.quote.close ?? null}
                  sessionReady={controlSession != null}
                  tradeReady={paperReady}
                  suspended={Boolean(paperKline?.quote.suspended)}
                  delisted={Boolean(paperKline?.quote.delisted)}
                  hasBar={Boolean(paperKline && paperKline.quote.close != null && paperKline.quote.tradeDate === paperKline.priceDate)}
                  quotes={paperQuotes}
                  onAccountChange={setPaperAccount}
                  onSelectStock={(code) => setSelection({ kind: "stock", code })}
                  dateControls={dateJump}
                />
              </div>
            </section>
          </div>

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
          <li>大事记按公开资料整理，覆盖政策、行业、市场和重要公司公告，每条都有出处。列表按观察日分页加载，选中某只股票时会附带该公司事件。日期用公众能看到的那天。</li>
          <li>指数从各自的发布日起显示，发布日之前的回补点位已删除。</li>
        </ul>
      </DialogContent>
    </Dialog>
  );
}
