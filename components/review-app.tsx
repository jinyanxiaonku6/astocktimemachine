"use client";

import Link from "next/link";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toPng } from "html-to-image";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthDialog, LoginCodeDialog } from "@/components/challenge-account";
import {
  ReviewChart,
  autoExtremaForSeries,
  type ReviewAnnotation,
  type ArrowAnno,
  type EventLineAnno,
  type ExtremumAnno,
  type StageAnno,
  type ReviewPanelKey,
} from "@/components/review-chart";
import { fetchMe, loadPlayer, savePlayer, type AccountInfo, type Player } from "@/lib/challenge/client";
import type { ReviewCatalogItem, ReviewKind, ReviewSeries } from "@/lib/review";

type Catalog = {
  indices: ReviewCatalogItem[];
  industries: ReviewCatalogItem[];
  sw2: ReviewCatalogItem[];
  sw3: ReviewCatalogItem[];
  tradeMin: string;
  tradeMax: string;
  priceMax: string;
};

type Selected = { kind: ReviewKind; code: string; name: string };

type Portfolio = {
  id: string;
  name: string;
  stocks: Array<{ code: string; name: string }>;
};

type EventCandidate = {
  id: number;
  eventDate: string;
  category: string;
  title: string;
  summary: string;
};

const LS_ANNO = "hqtm-review-annotations-v1";
const LS_PORT = "hqtm-review-portfolios-v1";
const LS_TITLE = "hqtm-review-title-v1";
const LS_SYNC_OWNER = "hqtm-review-sync-owner-v1";

type SyncStatus = "local" | "loading" | "synced" | "saving" | "unavailable" | "error";

type CloudReviewPayload = {
  title: string;
  annotations: ReviewAnnotation[];
  portfolios: Portfolio[];
};

function mergeFirstSync(cloud: CloudReviewPayload, local: CloudReviewPayload): CloudReviewPayload {
  const seenAnno = new Set(cloud.annotations.map((a) => a.id));
  const seenPort = new Set(cloud.portfolios.map((p) => p.id));
  return {
    title: cloud.title && cloud.title !== "复盘图" ? cloud.title : local.title || "复盘图",
    annotations: [...cloud.annotations, ...local.annotations.filter((a) => !seenAnno.has(a.id))].slice(0, 500),
    portfolios: [...cloud.portfolios, ...local.portfolios.filter((p) => !seenPort.has(p.id))].slice(0, 100),
  };
}

function uid(prefix: string) {
  return prefix + "-" + Math.random().toString(36).slice(2, 10);
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function ReviewApp() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [stockQ, setStockQ] = useState("");
  const [stockHits, setStockHits] = useState<Array<{ code: string; name: string }>>([]);
  const [selected, setSelected] = useState<Selected[]>([]);
  const [start, setStart] = useState("2005-01-04");
  // 结束日默认取 catalog 返回的行情库最新日期；URL 带 end 或用户手动改过时不覆盖。
  const [end, setEnd] = useState("");
  const endPinnedRef = useRef(false);
  const [seriesList, setSeriesList] = useState<ReviewSeries[]>([]);
  const [loadingBars, setLoadingBars] = useState(false);
  const [barsError, setBarsError] = useState<string | null>(null);
  const [title, setTitle] = useState("复盘图");
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [annotationMode, setAnnotationMode] = useState<"select" | "arrow" | "eventLine" | "extremum" | "stage">("select");
  const [activePanelKey, setActivePanelKey] = useState<ReviewPanelKey | null>(null);
  const [events, setEvents] = useState<EventCandidate[]>([]);
  const [eventQ, setEventQ] = useState("");
  const [portfolios, setPortfolios] = useState<Portfolio[]>([]);
  const [portfolioName, setPortfolioName] = useState("");
  const [portfolioDraft, setPortfolioDraft] = useState<Array<{ code: string; name: string }>>([]);
  const [stageStart, setStageStart] = useState("");
  const [stageEnd, setStageEnd] = useState("");
  const [stageText, setStageText] = useState("");
  const [exporting, setExporting] = useState(false);
  const [viewMode, setViewMode] = useState<"panels" | "overlay">("panels");
  const [priceAdjust, setPriceAdjust] = useState<"none" | "qfq">("none");
  const [compactExport, setCompactExport] = useState(false);
  const [undoStack, setUndoStack] = useState<ReviewAnnotation[][]>([]);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [player, setPlayer] = useState<Player | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [newCode, setNewCode] = useState<{ name: string; code: string } | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("local");
  const exportRef = useRef<HTMLDivElement>(null);
  const readyRef = useRef(false);
  const urlTitlePinnedRef = useRef(false);
  const cloudReadyRef = useRef(false);
  const skipNextSaveRef = useRef(false);
  const latestPayloadRef = useRef<CloudReviewPayload>({ title: "复盘图", annotations: [], portfolios: [] });
  latestPayloadRef.current = { title, annotations, portfolios };

  const pushCloudState = useCallback(async (payload: CloudReviewPayload) => {
    setSyncStatus("saving");
    try {
      const res = await fetch("/api/review/state", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 503) {
        setSyncStatus("unavailable");
        return;
      }
      if (res.status === 401) {
        setAccount(null);
        cloudReadyRef.current = false;
        setSyncStatus("local");
        return;
      }
      if (!res.ok) {
        setSyncStatus("error");
        return;
      }
      setSyncStatus("synced");
    } catch {
      setSyncStatus("error");
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const itemsParam = params.get("items");
    const startParam = params.get("start");
    const endParam = params.get("end");
    const titleParam = params.get("title");
    const viewParam = params.get("view");
    if (startParam) setStart(startParam);
    if (endParam) {
      endPinnedRef.current = true;
      setEnd(endParam);
    }
    if (titleParam) {
      urlTitlePinnedRef.current = true;
      setTitle(titleParam);
    }
    if (viewParam === "overlay" || viewParam === "panels") setViewMode(viewParam);
    if (itemsParam) {
      const next: Selected[] = [];
      for (const part of itemsParam.split(",")) {
        const [kind, code] = part.split(":");
        if (!kind || !code) continue;
        next.push({ kind: kind as ReviewKind, code, name: code });
      }
      if (next.length) setSelected(next);
    }
    setAnnotations(loadJson(LS_ANNO, [] as ReviewAnnotation[]));
    setPortfolios(loadJson(LS_PORT, [] as Portfolio[]));
    if (!titleParam) setTitle(loadJson(LS_TITLE, "复盘图"));
    setPlayer(loadPlayer());
    readyRef.current = true;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const info = await fetchMe().catch(() => null);
      if (cancelled) return;
      if (!info) {
        setAccount(null);
        setSyncStatus("local");
        return;
      }
      setAccount(info);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!account) {
      cloudReadyRef.current = false;
      return;
    }
    let cancelled = false;
    cloudReadyRef.current = false;
    setSyncStatus("loading");
    void (async () => {
      try {
        const res = await fetch("/api/review/state", { cache: "no-store" });
        if (cancelled) return;
        if (res.status === 503) {
          setSyncStatus("unavailable");
          return;
        }
        if (res.status === 401) {
          setAccount(null);
          setSyncStatus("local");
          return;
        }
        if (!res.ok) {
          setSyncStatus("error");
          return;
        }
        const data = (await res.json()) as { state: CloudReviewPayload | null };
        if (cancelled) return;
        const localState: CloudReviewPayload = {
          title: loadJson(LS_TITLE, "复盘图"),
          annotations: loadJson(LS_ANNO, [] as ReviewAnnotation[]),
          portfolios: loadJson(LS_PORT, [] as Portfolio[]),
        };
        const hasLocal =
          localState.annotations.length > 0 ||
          localState.portfolios.length > 0 ||
          (localState.title !== "复盘图" && localState.title.trim().length > 0);
        let prevOwner: string | null = null;
        try {
          prevOwner = localStorage.getItem(LS_SYNC_OWNER);
        } catch {
          /* ignore */
        }

        const markOwner = () => {
          try {
            localStorage.setItem(LS_SYNC_OWNER, account.playerId);
          } catch {
            /* ignore */
          }
        };

        if (!data.state) {
          markOwner();
          cloudReadyRef.current = true;
          if (hasLocal) {
            await pushCloudState(localState);
          } else {
            setSyncStatus("synced");
          }
          return;
        }

        if (prevOwner !== account.playerId && hasLocal) {
          const merged = mergeFirstSync(data.state, localState);
          skipNextSaveRef.current = true;
          setAnnotations(merged.annotations);
          setPortfolios(merged.portfolios);
          if (!urlTitlePinnedRef.current) setTitle(merged.title);
          markOwner();
          cloudReadyRef.current = true;
          await pushCloudState(merged);
          return;
        }

        skipNextSaveRef.current = true;
        setAnnotations(data.state.annotations);
        setPortfolios(data.state.portfolios);
        if (!urlTitlePinnedRef.current) setTitle(data.state.title);
        markOwner();
        cloudReadyRef.current = true;
        setSyncStatus("synced");
      } catch {
        if (!cancelled) setSyncStatus("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [account, pushCloudState]);

  useEffect(() => {
    if (!readyRef.current) return;
    localStorage.setItem(LS_ANNO, JSON.stringify(annotations));
  }, [annotations]);

  useEffect(() => {
    if (!readyRef.current) return;
    localStorage.setItem(LS_PORT, JSON.stringify(portfolios));
  }, [portfolios]);

  useEffect(() => {
    if (!readyRef.current) return;
    localStorage.setItem(LS_TITLE, JSON.stringify(title));
  }, [title]);

  useEffect(() => {
    if (!readyRef.current || !account || !cloudReadyRef.current) return;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void pushCloudState({ title, annotations, portfolios });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [title, annotations, portfolios, account, pushCloudState]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/review/catalog");
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || "读取清单失败");
        if (!cancelled) {
          setCatalog(data);
          const latest = typeof data.priceMax === "string" && data.priceMax ? data.priceMax : data.tradeMax;
          if (!endPinnedRef.current && typeof latest === "string" && latest) setEnd(latest);
          setSelected((prev) =>
            prev.map((s) => {
              const pools = [...data.indices, ...data.industries, ...data.sw2, ...data.sw3];
              const hit = pools.find((x: ReviewCatalogItem) => x.kind === s.kind && x.code === s.code);
              return hit ? { kind: hit.kind, code: hit.code, name: hit.name } : s;
            }),
          );
        }
      } catch (e) {
        if (!cancelled) setCatalogError(e instanceof Error ? e.message : "读取清单失败");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!stockQ.trim()) {
      setStockHits([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/api/stocks?asOf=" + end + "&q=" + encodeURIComponent(stockQ.trim()) + "&limit=20");
        const data = await res.json();
        if (!res.ok) return;
        setStockHits(
          (data.stocks || []).map((s: { code: string; name: string }) => ({
            code: s.code,
            name: s.name,
          })),
        );
      } catch {
        /* ignore */
      }
    }, 250);
    return () => clearTimeout(t);
  }, [stockQ, end]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(
          "/api/review/events?start=" +
            encodeURIComponent(start) +
            "&end=" +
            encodeURIComponent(end) +
            "&q=" +
            encodeURIComponent(eventQ) +
            "&limit=100",
        );
        const data = await res.json();
        if (!res.ok) return;
        if (!cancelled) setEvents(data.events || []);
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [start, end, eventQ]);

  const selectedKeys = useMemo(
    () => new Set(selected.map((s) => s.kind + ":" + s.code)),
    [selected],
  );

  const toggleItem = useCallback((item: ReviewCatalogItem | Selected) => {
    const key = item.kind + ":" + item.code;
    setSelected((prev) => {
      if (prev.some((p) => p.kind + ":" + p.code === key)) {
        return prev.filter((p) => p.kind + ":" + p.code !== key);
      }
      return [...prev, { kind: item.kind, code: item.code, name: item.name }];
    });
  }, []);

  const loadBars = useCallback(async () => {
    if (!selected.length) {
      setSeriesList([]);
      return;
    }
    setLoadingBars(true);
    setBarsError(null);
    try {
      const items = selected.map((s) => s.kind + ":" + s.code).join(",");
      const res = await fetch(
        "/api/review/bars?items=" +
          encodeURIComponent(items) +
          "&start=" +
          encodeURIComponent(start) +
          "&end=" +
          encodeURIComponent(end),
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || "读取日线失败");
      const loaded: ReviewSeries[] = data.series || [];
      setSeriesList(loaded);
      // URL 直接带入个股（如主页「去复盘」）时，用接口返回的真实名称补全左侧已选标签
      if (loaded.length) {
        setSelected((prev) => {
          let changed = false;
          const next = prev.map((s) => {
            if (s.name !== s.code) return s;
            const hit = loaded.find((x) => x.kind === s.kind && x.code === s.code);
            if (hit && hit.name && hit.name !== s.name) {
              changed = true;
              return { ...s, name: hit.name };
            }
            return s;
          });
          return changed ? next : prev;
        });
      }
    } catch (e) {
      setBarsError(e instanceof Error ? e.message : "读取日线失败");
    } finally {
      setLoadingBars(false);
    }
  }, [selected, start, end]);

  useEffect(() => {
    void loadBars();
  }, [loadBars]);

  const filterItems = (items: ReviewCatalogItem[]) => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) => it.name.toLowerCase().includes(q) || it.code.toLowerCase().includes(q),
    );
  };

  const commitAnnotations = useCallback((updater: (prev: ReviewAnnotation[]) => ReviewAnnotation[]) => {
    setAnnotations((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        setUndoStack((stack) => [...stack.slice(-29), prev]);
      }
      return next;
    });
  }, []);

  const undoAnnotations = useCallback(() => {
    setUndoStack((stack) => {
      if (!stack.length) return stack;
      const last = stack[stack.length - 1];
      setAnnotations(last);
      return stack.slice(0, -1);
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z" || e.shiftKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      e.preventDefault();
      undoAnnotations();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undoAnnotations]);

  const onAddArrow = useCallback((panelKey: ReviewPanelKey, tradeDate: string) => {
    const anno: ArrowAnno = {
      id: uid("arrow"),
      type: "arrow",
      panelKey,
      tradeDate,
      text: tradeDate,
      anchor: "high",
      boxX: 0.55,
      boxY: 0.16,
    };
    commitAnnotations((prev) => [...prev, anno]);
  }, [commitAnnotations]);

  const onAddEventLine = useCallback((tradeDate: string) => {
    const anno: EventLineAnno = {
      id: uid("ev"),
      type: "eventLine",
      tradeDate,
      text: tradeDate,
    };
    commitAnnotations((prev) => [...prev, anno]);
  }, [commitAnnotations]);

  const onAddExtremum = useCallback((panelKey: ReviewPanelKey, tradeDate: string, close: number) => {
    const anno: ExtremumAnno = {
      id: uid("ex"),
      type: "extremum",
      panelKey,
      tradeDate,
      text: tradeDate + String.fromCharCode(10) + close.toFixed(2),
    };
    commitAnnotations((prev) => [...prev, anno]);
  }, [commitAnnotations]);

  const onUpdateAnnotation = useCallback((id: string, patch: Partial<ReviewAnnotation>) => {
    setAnnotations((prev) => prev.map((a) => (a.id === id ? ({ ...a, ...patch } as ReviewAnnotation) : a)));
  }, []);

  const onDeleteAnnotation = useCallback((id: string) => {
    commitAnnotations((prev) => prev.filter((a) => a.id !== id));
  }, [commitAnnotations]);

  function clearAllAnnotations() {
    if (!annotations.length) return;
    commitAnnotations(() => []);
  }

  function addAutoExtrema() {
    const next = seriesList.flatMap((s) => autoExtremaForSeries(s, priceAdjust));
    commitAnnotations((prev) => {
      const withoutAuto = prev.filter((a) => !(a.type === "extremum" && a.id.startsWith("auto-")));
      return [...withoutAuto, ...next];
    });
  }

  function addStage() {
    if (!stageStart || !stageEnd || !stageText.trim()) return;
    const anno: StageAnno = {
      id: uid("stage"),
      type: "stage",
      startDate: stageStart,
      endDate: stageEnd,
      text: stageText.trim(),
    };
    commitAnnotations((prev) => [...prev, anno]);
    setStageText("");
  }

  function placeEvent(ev: EventCandidate) {
    const anno: EventLineAnno = {
      id: uid("ev"),
      type: "eventLine",
      tradeDate: ev.eventDate,
      text: ev.eventDate + String.fromCharCode(10) + ev.title,
    };
    commitAnnotations((prev) => [...prev, anno]);
  }

  function applyDatePreset(preset: "1y" | "2015" | "2023" | "2026" | "5y" | "all") {
    const latest = catalog?.tradeMax || end || "2026-12-25";
    const shiftYears = (iso: string, years: number) => {
      const y = Number(iso.slice(0, 4)) - years;
      return `${y}${iso.slice(4)}`;
    };
    endPinnedRef.current = true;
    if (preset === "1y") {
      setStart(shiftYears(latest, 1));
      setEnd(latest);
    } else if (preset === "5y") {
      setStart(shiftYears(latest, 5));
      setEnd(latest);
    } else if (preset === "2015") {
      setStart("2015-01-05");
      setEnd("2015-12-31");
    } else if (preset === "2023") {
      setStart("2023-01-03");
      setEnd("2023-12-29");
    } else if (preset === "2026") {
      setStart("2026-01-05");
      setEnd(latest);
    } else {
      setStart("2005-01-04");
      setEnd(latest);
    }
  }

  function savePortfolio() {
    if (!portfolioName.trim() || portfolioDraft.length < 1) return;
    const p: Portfolio = {
      id: uid("pf"),
      name: portfolioName.trim(),
      stocks: portfolioDraft,
    };
    setPortfolios((prev) => [...prev, p]);
    setPortfolioName("");
    setPortfolioDraft([]);
  }

  function applyPortfolio(p: Portfolio) {
    setSelected((prev) => {
      const map = new Map(prev.map((s) => [s.kind + ":" + s.code, s]));
      for (const st of p.stocks) {
        map.set("stock:" + st.code, { kind: "stock", code: st.code, name: st.name });
      }
      return [...map.values()];
    });
  }

  async function exportPng() {
    if (!exportRef.current) return;
    setExporting(true);
    try {
      // wait a frame so overlays settle
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const dataUrl = await toPng(exportRef.current, {
        cacheBust: true,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
        filter: (node) => {
          if (node instanceof HTMLElement && node.dataset?.exportIgnore === "1") return false;
          return true;
        },
      });
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = "review-" + start + "-" + end + ".png";
      a.click();
    } catch (e) {
      alert(e instanceof Error ? e.message : "导出失败");
    } finally {
      setExporting(false);
    }
  }

  function exportAnnoJson() {
    const blob = new Blob([JSON.stringify({ title, annotations }, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "review-annotations.json";
    a.click();
  }

  function importAnnoJson(file: File) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result));
        if (typeof data.title === "string") setTitle(data.title);
        if (Array.isArray(data.annotations)) commitAnnotations(() => data.annotations);
      } catch {
        alert("标注 JSON 无法解析");
      }
    };
    reader.readAsText(file);
  }

  function renderGroup(label: string, items: ReviewCatalogItem[]) {
    const filtered = filterItems(items);
    if (!filtered.length && search.trim()) return null;
    return (
      <div className="mb-3">
        <div className="mb-1 text-xs font-medium text-[#404040]">
          {label}
          <span className="ml-1 text-muted-foreground">({items.length})</span>
        </div>
        <div className="max-h-40 space-y-0.5 overflow-y-auto pr-1">
          {filtered.map((it) => {
            const key = it.kind + ":" + it.code;
            const on = selectedKeys.has(key);
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleItem(it)}
                className={
                  "flex w-full items-start justify-between gap-2 rounded px-1.5 py-1 text-left text-xs " +
                  (on ? "bg-[#003778] text-white" : "hover:bg-[#f0ebe3]")
                }
              >
                <span>
                  <span className="font-medium">{it.name}</span>
                  <span className={on ? "ml-1 opacity-80" : "ml-1 text-muted-foreground"}>{it.code}</span>
                </span>
                <span className={on ? "shrink-0 opacity-80" : "shrink-0 text-[10px] text-muted-foreground"}>
                  {it.startDate > "1999-12-30" ? "起 " + it.startDate.slice(0, 7) : ""}
                  {it.discontinued ? " 已停更" : ""}
                </span>
              </button>
            );
          })}
          {!filtered.length && <p className="px-1 text-[11px] text-muted-foreground">暂无</p>}
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen bg-[#faf7f1] text-[#1c1916]"
      style={{ fontFamily: 'Arial, "Kaiti SC", "STKaiti", "KaiTi", "楷体", "Noto Serif CJK SC", serif' }}
    >
      <header className="border-b border-[#e6ddd0] bg-[#faf7f1]">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-3 px-4 py-3">
          <Link href="/" className="text-sm text-[#003778] underline-offset-2 hover:underline">
            股票时光机
          </Link>
          <h1 className="text-base font-semibold">复盘</h1>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {account ? (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {syncStatus === "synced" && `已云同步 · ${account.name}`}
                {(syncStatus === "loading" || syncStatus === "saving") && `云同步中… · ${account.name}`}
                {syncStatus === "unavailable" && `本机保存（云同步待启用） · ${account.name}`}
                {syncStatus === "error" && (
                  <>
                    <span className="text-up">云同步失败</span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void pushCloudState(latestPayloadRef.current)}
                    >
                      重试
                    </Button>
                  </>
                )}
              </span>
            ) : (
              player && (
                <Button size="sm" variant="outline" onClick={() => setAuthOpen(true)}>
                  登录云同步
                </Button>
              )
            )}
            <Button nativeButton={false} variant="outline" size="sm" render={<a href="/challenge" />}>
              时光盲盒
            </Button>
            <Button nativeButton={false} variant="outline" size="sm" render={<Link href="/" />}>
              回主页
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid max-w-[1400px] grid-cols-1 gap-4 px-4 py-4 lg:grid-cols-[270px_minmax(0,1fr)_310px]">
        <aside className="rounded-md border border-[#e6ddd0] bg-white p-3">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索指数 / 行业"
            className="mb-3"
          />
          {catalogError && <p className="mb-2 text-xs text-up">{catalogError}</p>}
          {!catalog && !catalogError && <p className="text-xs text-muted-foreground">正在读取清单…</p>}
          {catalog && (
            <>
              {renderGroup("宽基指数", catalog.indices)}
              {renderGroup("申万一级", catalog.industries)}
              {renderGroup("申万二级", catalog.sw2)}
              {renderGroup("申万三级", catalog.sw3)}
            </>
          )}

          <div className="mt-4 border-t border-[#eee7db] pt-3">
            <div className="mb-1 text-xs font-medium">个股</div>
            <Input value={stockQ} onChange={(e) => setStockQ(e.target.value)} placeholder="搜索代码或名称" />
            <div className="mt-1 max-h-36 space-y-0.5 overflow-y-auto">
              {stockHits.map((s) => {
                const on = selectedKeys.has("stock:" + s.code);
                return (
                  <button
                    key={s.code}
                    type="button"
                    className={
                      "flex w-full justify-between rounded px-1.5 py-1 text-left text-xs " +
                      (on ? "bg-[#003778] text-white" : "hover:bg-[#f0ebe3]")
                    }
                    onClick={() =>
                      toggleItem({ kind: "stock", code: s.code, name: s.name, startDate: "", endDate: null, discontinued: false })
                    }
                  >
                    <span>
                      {s.name} <span className="opacity-70">{s.code}</span>
                    </span>
                    <span
                      className="text-[10px] opacity-80"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPortfolioDraft((prev) =>
                          prev.some((p) => p.code === s.code)
                            ? prev.filter((p) => p.code !== s.code)
                            : [...prev, s],
                        );
                      }}
                    >
                      {portfolioDraft.some((p) => p.code === s.code) ? "组合✓" : "+组合"}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-4 border-t border-[#eee7db] pt-3">
            <div className="mb-1 text-xs font-medium">个股组合（分栏各占一板；同图画原始收盘折线）</div>
            <Input
              value={portfolioName}
              onChange={(e) => setPortfolioName(e.target.value)}
              placeholder="组合名称"
              className="mb-1"
            />
            <p className="mb-1 text-[11px] text-muted-foreground">
              草稿 {portfolioDraft.length} 只：{portfolioDraft.map((p) => p.name).join("、") || "无"}
            </p>
            <Button size="sm" variant="outline" onClick={savePortfolio} disabled={!portfolioName.trim() || !portfolioDraft.length}>
              保存组合
            </Button>
            <div className="mt-2 space-y-1">
              {portfolios.map((p) => (
                <div key={p.id} className="flex items-center gap-1 text-xs">
                  <button type="button" className="underline" onClick={() => applyPortfolio(p)}>
                    {p.name}（{p.stocks.length}）
                  </button>
                  <button
                    type="button"
                    className="text-muted-foreground"
                    onClick={() => setPortfolios((prev) => prev.filter((x) => x.id !== p.id))}
                  >
                    删
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-4 border-t border-[#eee7db] pt-3">
            <div className="mb-1 text-xs font-medium">已选</div>
            <div className="flex flex-wrap gap-1">
              {selected.map((s) => (
                <button
                  key={s.kind + ":" + s.code}
                  type="button"
                  className="rounded bg-[#eef3f9] px-1.5 py-0.5 text-[11px]"
                  onClick={() => toggleItem(s)}
                >
                  {s.name} ×
                </button>
              ))}
              {!selected.length && <span className="text-[11px] text-muted-foreground">尚未选择</span>}
            </div>
          </div>
        </aside>

        <section className="min-w-0 space-y-3">
          <div className="space-y-2 rounded-md border border-[#e6ddd0] bg-white p-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="text-xs">
                起始日
                <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="mt-1 w-[144px]" />
              </label>
              <label className="text-xs">
                结束日
                <Input
                  type="date"
                  value={end}
                  onChange={(e) => {
                    endPinnedRef.current = true;
                    setEnd(e.target.value);
                  }}
                  className="mt-1 w-[144px]"
                />
              </label>
              <label className="min-w-[200px] flex-1 text-xs">
                图标题
                <Input value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1" />
              </label>
              <div className="flex items-center gap-1 text-xs">
                <Button size="sm" variant={viewMode === "panels" ? "default" : "outline"} onClick={() => setViewMode("panels")}>
                  分栏
                </Button>
                <Button size="sm" variant={viewMode === "overlay" ? "default" : "outline"} onClick={() => setViewMode("overlay")}>
                  同图
                </Button>
              </div>
              {selected.some((s) => s.kind === "stock") && (
                <div className="flex items-center gap-1 text-xs" title="仅影响复盘页个股显示与区间统计，主页保持不复权">
                  <Button size="sm" variant={priceAdjust === "none" ? "default" : "outline"} onClick={() => setPriceAdjust("none")}>
                    不复权
                  </Button>
                  <Button size="sm" variant={priceAdjust === "qfq" ? "default" : "outline"} onClick={() => setPriceAdjust("qfq")}>
                    前复权
                  </Button>
                </div>
              )}
              <Button size="sm" onClick={() => void loadBars()} disabled={loadingBars}>
                {loadingBars ? "读取中…" : "刷新日线"}
              </Button>
              <Button
                size="sm"
                variant={compactExport ? "default" : "outline"}
                onClick={() => setCompactExport((v) => !v)}
                title="收紧多栏高度，导出更适合 PPT/微信 的横屏宽图"
              >
                {compactExport ? "宽屏PPT ✓" : "宽屏PPT"}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void exportPng()} disabled={exporting || !seriesList.length}>
                {exporting ? "导出中…" : "导出 PNG"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>快捷区间：</span>
              {(
                [
                  ["1y", "近1年"],
                  ["2015", "2015牛熊"],
                  ["2023", "2023 AI"],
                  ["2026", "2026全年"],
                  ["5y", "近5年"],
                  ["all", "全部"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => applyDatePreset(id)}
                  className="rounded border border-[#e6ddd0] bg-[#faf7f1] px-2 py-0.5 text-[#1c1916] hover:bg-[#efe8dc]"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-md border border-[#e6ddd0] bg-white p-2 text-xs">
            {(
              [
                ["select", "选择"],
                ["arrow", "箭头标注"],
                ["eventLine", "竖虚线事件"],
                ["extremum", "高低点标签"],
                ["stage", "阶段色条"],
              ] as const
            ).map(([id, label]) => (
              <Button
                key={id}
                size="sm"
                variant={annotationMode === id ? "default" : "outline"}
                onClick={() => setAnnotationMode(id)}
              >
                {label}
              </Button>
            ))}
            <Button size="sm" variant="outline" onClick={addAutoExtrema} disabled={!seriesList.length}>
              自动标高低点
            </Button>
            <Button size="sm" variant="outline" onClick={undoAnnotations} disabled={!undoStack.length} title="快捷键 Ctrl+Z">
              撤销{undoStack.length ? ` (${undoStack.length})` : ""}
            </Button>
            <Button size="sm" variant="outline" onClick={clearAllAnnotations} disabled={!annotations.length}>
              清空标注
            </Button>
            <Button size="sm" variant="outline" onClick={exportAnnoJson}>
              导出标注 JSON
            </Button>
            <label className="inline-flex cursor-pointer items-center gap-1 text-xs">
              导入标注
              <input
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) importAnnoJson(f);
                }}
              />
            </label>
          </div>

          {annotationMode === "stage" && (
            <div className="flex flex-wrap items-end gap-2 rounded-md border border-[#e6ddd0] bg-white p-2 text-xs">
              <label>
                阶段起
                <Input type="date" value={stageStart} onChange={(e) => setStageStart(e.target.value)} className="mt-1 w-[140px]" />
              </label>
              <label>
                阶段止
                <Input type="date" value={stageEnd} onChange={(e) => setStageEnd(e.target.value)} className="mt-1 w-[140px]" />
              </label>
              <label className="min-w-[180px] flex-1">
                文字
                <Input value={stageText} onChange={(e) => setStageText(e.target.value)} className="mt-1" />
              </label>
              <Button size="sm" onClick={addStage}>
                添加阶段
              </Button>
            </div>
          )}

          {barsError && (
            <p className="border border-up/40 bg-card px-3 py-2 text-sm text-up" role="alert">
              {barsError}
            </p>
          )}

          <ReviewChart
            seriesList={seriesList}
            annotations={annotations}
            title={title}
            viewMode={viewMode}
            priceAdjust={priceAdjust}
            compactExport={compactExport}
            annotationMode={annotationMode}
            activePanelKey={activePanelKey}
            onActivePanelKey={setActivePanelKey}
            onAddArrow={onAddArrow}
            onAddEventLine={onAddEventLine}
            onAddExtremum={onAddExtremum}
            onUpdateAnnotation={onUpdateAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            exportRef={exportRef}
          />
        </section>

        <aside className="rounded-md border border-[#e6ddd0] bg-white p-3">
          <div className="mb-2 text-xs font-medium">库内大事记（点一下加入竖虚线）</div>
          <Input
            value={eventQ}
            onChange={(e) => setEventQ(e.target.value)}
            placeholder="搜索大事"
            className="mb-2"
          />
          <div className="max-h-[70vh] overflow-y-auto">
            {events.map((ev) => (
              <button
                key={ev.id}
                type="button"
                className="grid w-full grid-cols-[4.9rem_minmax(0,1fr)] items-baseline gap-x-2 border-b border-[#f0ebe3] px-1.5 py-1.5 text-left text-[12px] leading-[18px] last:border-b-0 hover:bg-[#f0ebe3]"
                onClick={() => placeEvent(ev)}
                title={ev.summary}
              >
                <span
                  className="whitespace-nowrap tabular-nums text-[#808080]"
                  style={{ fontFamily: 'Arial, "Liberation Sans", sans-serif' }}
                >
                  {ev.eventDate}
                </span>
                <span className="min-w-0 break-words text-[#1c1916]">{ev.title}</span>
              </button>
            ))}
            {!events.length && <p className="text-[11px] text-muted-foreground">当前区间暂无大事</p>}
          </div>
        </aside>
      </main>
      {authOpen && player && (
        <AuthDialog
          player={player}
          onRegistered={(info) => {
            const next = { playerId: info.playerId, nickname: info.name };
            savePlayer(next);
            setPlayer(next);
            setAccount({ playerId: info.playerId, name: info.name });
            setAuthOpen(false);
            setNewCode({ name: info.name, code: info.loginCode });
          }}
          onClose={() => setAuthOpen(false)}
        />
      )}
      {newCode && <LoginCodeDialog name={newCode.name} code={newCode.code} onDone={() => setNewCode(null)} />}
    </div>
  );
}
