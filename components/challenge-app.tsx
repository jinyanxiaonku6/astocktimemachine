"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KlineChart, type KlineMarker } from "@/components/kline-chart";
import { normalizeGameId, randomGameId } from "@/lib/challenge/id";
import {
  fetchBoard,
  fetchReplay,
  loadPlayer,
  renameOnServer,
  savePlayer,
  submitScore,
  type Player,
} from "@/lib/challenge/client";
import { ConfirmStartDialog, ShareGameButton, payloadFromView } from "@/components/challenge-share";
import { decideBoot } from "@/lib/challenge/share";
import { validateNickname } from "@/lib/challenge/nickname";
import { NICKNAME_MAX, type BoardView } from "@/lib/challenge/score-types";
import type { ChallengeOrder, ChallengeView, LedgerItem } from "@/lib/challenge/game";
import { formatNumber, formatPct, toneClass } from "@/lib/format";
import { quickLots } from "@/lib/paper-trading";
import { cn } from "@/lib/utils";

const STORAGE_KEY = "hqtm:challenge:v1";
const KAI = '"Kaiti SC","STKaiti","KaiTi","BiauKai","Songti SC","Noto Serif SC",serif';
/** 开局后历史上限 120 根，初始只露出右侧约 80 根（接近原来 60 根历史加持有期的密度），可向左拖看更早的。 */
const INITIAL_VISIBLE_BARS = 80;
const QUICK = [
  { label: "1/4", value: 0.25 },
  { label: "1/2", value: 0.5 },
  { label: "全部", value: 1 },
];

type Saved = {
  id: string;
  step: number;
  orders: ChallengeOrder[];
  revealed: boolean;
  /** 服务器签发的进度凭证 */
  token?: string;
  /** 这一局的成绩是否已经提交 */
  scoreSent?: boolean;
};

function loadSaved(): Saved | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Saved;
    if (!normalizeGameId(value.id) || !Number.isInteger(value.step) || !Array.isArray(value.orders)) return null;
    return value;
  } catch {
    return null;
  }
}

function save(value: Saved) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    /* 隐私模式等 */
  }
}

async function requestView(saved: Saved, reveal: boolean): Promise<ChallengeView> {
  const response = await fetch("/api/challenge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: saved.id, step: saved.step, orders: saved.orders, token: saved.token, reveal }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.message ?? "读取失败。");
  return body as ChallengeView;
}

const KIND_LABEL: Record<LedgerItem["kind"], string> = {
  buy: "买入",
  sell: "卖出",
  dividend: "分红到账",
  bonus: "送转到账",
  rights: "配股",
};

function dayLabel(t: number) {
  return t === 0 ? "开局日" : `第 ${t} 天`;
}

export function ChallengeApp() {
  const [saved, setSaved] = useState<Saved | null>(null);
  const [view, setView] = useState<ChallengeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lots, setLots] = useState("1");
  const [codeInput, setCodeInput] = useState("");
  const [copied, setCopied] = useState(false);
  const [player, setPlayer] = useState<Player | null>(null);
  const [nicknameOpen, setNicknameOpen] = useState(false);
  const [board, setBoard] = useState<BoardView | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [boardState, setBoardState] = useState<"idle" | "loading" | "off" | "failed">("idle");
  const [boardError, setBoardError] = useState<string | null>(null);
  const [replayId, setReplayId] = useState<string | null>(null);
  const [pendingStart, setPendingStart] = useState<{ id: string; currentId: string } | null>(null);
  const submitting = useRef(false);
  const currentId = useRef<string | null>(null);

  const run = useCallback(async (next: Saved, reveal: boolean, persist = true) => {
    setBusy(true);
    setError(null);
    try {
      const result = await requestView(next, reveal);
      const accepted = { ...next, orders: next.orders.slice(0, result.accepted), token: result.token };
      setSaved(accepted);
      if (persist) save(accepted);
      setView(result);
      return result;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const me = loadPlayer();
    setPlayer(me);
    if (!me.nickname) setNicknameOpen(true);
    const existing = loadSaved();
    const decision = decideBoot(window.location.search, existing);
    const begin = (id: string, persist: boolean) => {
      setNotice(null);
      setLots("1");
      setBoard(null);
      setBoardOpen(false);
      setBoardState("idle");
      setBoardError(null);
      setReplayId(null);
      setView(null);
      setSaved(null);
      void run({ id, step: 0, orders: [], revealed: false }, false, persist);
    };
    if (decision.action === "replay") {
      void (async () => {
        setBusy(true);
        try {
          const stored = await fetchReplay({ id: decision.id, playerId: me.playerId });
          setReplayId(decision.id);
          await run({ id: decision.id, step: 20, orders: stored.orders, revealed: true, token: stored.token, scoreSent: true }, true, false);
          const result = await fetchBoard({ id: decision.id, playerId: me.playerId }).catch(() => null);
          if (result) setBoard(result);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      })();
      return;
    }
    if (decision.action === "start") {
      begin(decision.id, true);
      return;
    }
    if (decision.action === "confirm-start") {
      setPendingStart({ id: decision.id, currentId: decision.currentId });
      if (existing) void run(existing, existing.revealed);
      return;
    }
    if (decision.action === "clear-stale") {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        /* ignore */
      }
      setNotice("上次留下的进度是旧版本的，已经清掉，请新开一局。");
      return;
    }
    if (decision.action === "resume" && existing) void run(existing, existing.revealed);
  }, [run]);

  const clearChallengeQuery = () => {
    if (window.location.search) window.history.replaceState(null, "", "/challenge");
  };

  const leaveReplay = () => {
    if (replayId) setReplayId(null);
    clearChallengeQuery();
  };

  const start = (id: string, keepQuery = false) => {
    setNotice(null);
    setLots("1");
    setBoard(null);
    setBoardOpen(false);
    setBoardState("idle");
    setBoardError(null);
    setPendingStart(null);
    if (replayId) setReplayId(null);
    if (keepQuery) window.history.replaceState(null, "", `/challenge?id=${id}`);
    else clearChallengeQuery();
    // 先清掉上一局，免得上一局的结算状态在新局加载期间又触发一次排名请求
    setView(null);
    setSaved(null);
    void run({ id, step: 0, orders: [], revealed: false }, false);
  };

  const trade = async (side: "buy" | "sell") => {
    if (!saved || !view) return;
    const count = Number(lots);
    if (!Number.isInteger(count) || count < 1) {
      setNotice("手数要填正整数。");
      return;
    }
    const next = { ...saved, orders: [...saved.orders, { step: saved.step, side, lots: count }] };
    const result = await run(next, false);
    if (!result) return;
    if (result.rejected) setNotice(`${side === "buy" ? "买入" : "卖出"}没有成交：${result.rejected.reason}`);
    else setNotice(`${side === "buy" ? "买入" : "卖出"} ${count} 手，成交价 ${formatNumber(result.today.close)}。`);
  };

  const advance = () => {
    if (!saved) return;
    setNotice(null);
    if (saved.step >= (view?.holdDays ?? 20)) {
      void run({ ...saved, revealed: true }, true);
      return;
    }
    void run({ ...saved, step: saved.step + 1 }, false);
  };

  const chartBars = useMemo(() => {
    if (!view) return [];
    return view.bars.map((bar, i) => ({
      tradeDate: view.reveal ? view.reveal.dates[i] : `t:${bar.t}`,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      amount: bar.amount,
      totalMv: bar.totalMv,
    }));
  }, [view]);

  const chartMarkers = useMemo<KlineMarker[]>(() => {
    if (!view) return [];
    const grouped = new Map<string, KlineMarker & { lots: number }>();
    view.ledger.forEach((item, i) => {
      if (item.kind !== "buy" && item.kind !== "sell") return;
      const tradeDate = view.reveal ? view.reveal.ledgerDates[i] : `t:${item.t}`;
      const key = `${tradeDate}-${item.kind}`;
      const lots = item.shares / 100;
      const prev = grouped.get(key);
      if (prev) {
        prev.lots += lots;
        prev.text = `${item.kind === "buy" ? "买" : "卖"}${prev.lots}手`;
        return;
      }
      grouped.set(key, {
        tradeDate,
        side: item.kind,
        lots,
        text: `${item.kind === "buy" ? "买" : "卖"}${lots}手`,
      });
    });
    return [...grouped.values()];
  }, [view]);

  const copyId = async () => {
    if (!saved) return;
    try {
      await navigator.clipboard.writeText(saved.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };

  const enterCode = () => {
    const id = normalizeGameId(codeInput);
    if (!id) {
      setError("局号是 6 位字母数字（不含 0、1、I、L、O）。");
      return;
    }
    setCodeInput("");
    start(id);
  };

  const finishedNow = Boolean(view?.reveal);
  const savedId = saved?.id;
  currentId.current = savedId ?? null;
  const scoreSent = saved?.scoreSent;
  const nickname = player?.nickname ?? null;

  // 结算后：没提交过就提交成绩（服务器重算）；提交过就只取排名
  useEffect(() => {
    if (!finishedNow || !saved || !player || !nickname || replayId || board || boardState !== "idle" || submitting.current) return;
    submitting.current = true;
    setBoardState("loading");
    setBoardError(null);
    const job = scoreSent
      ? fetchBoard({ id: saved.id, playerId: player.playerId })
      : submitScore({ id: saved.id, orders: saved.orders, token: saved.token, playerId: player.playerId, nickname });
    job
      .then((result) => {
        if (currentId.current !== result.game) return;
        setBoard(result);
        setBoardState("idle");
        if (!scoreSent) {
          const next = { ...saved, scoreSent: true };
          setSaved(next);
          save(next);
        }
      })
      .catch((err) => {
        const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
        if (code === "SCORES_DISABLED" || code === "SCORES_NOT_READY") setBoardState("off");
        else {
          setBoardState("failed");
          setBoardError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        submitting.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finishedNow, savedId, scoreSent, player, nickname, replayId, board, boardState]);

  const retryBoard = () => {
    setBoardState("idle");
    setBoardError(null);
    setBoard(null);
  };

  const saveNickname = async (raw: string): Promise<string | null> => {
    const checked = validateNickname(raw);
    if (!checked.ok) return checked.reason;
    if (!player) return "请稍后再试。";
    const next = { ...player, nickname: checked.value };
    try {
      await renameOnServer({ playerId: player.playerId, nickname: checked.value });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      // 成绩榜没开通时昵称先只存在本机
      if (code !== "SCORES_DISABLED" && code !== "SCORES_NOT_READY") return err instanceof Error ? err.message : String(err);
    }
    savePlayer(next);
    setPlayer(next);
    setNicknameOpen(false);
    // 改名后排名里的昵称同步刷新
    setBoard((prev) =>
      prev ? { ...prev, top: prev.top.map((row) => (row.isMe ? { ...row, nickname: checked.value } : row)) } : prev,
    );
    return null;
  };

  const account = view?.account;
  const today = view?.today;
  const reveal = view?.reveal;
  const holdDays = view?.holdDays ?? 20;
  const finished = Boolean(reveal);
  const atEnd = (saved?.step ?? 0) >= holdDays;

  return (
    <div className="mx-auto min-h-screen max-w-[1400px] px-4 pb-10 sm:px-6" aria-busy={busy}>
      <header className="border-b border-foreground/80 pt-6 pb-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs tracking-[0.35em] text-muted-foreground">A SHARE · CHALLENGE</p>
            <h1 className="text-4xl leading-none sm:text-5xl" style={{ fontFamily: KAI }}>
              时光盲盒
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {nickname && (
              <span className="flex items-center gap-1 text-sm text-muted-foreground">
                昵称
                <span className="text-foreground">{nickname}</span>
                <Button size="xs" variant="ghost" onClick={() => setNicknameOpen(true)}>
                  修改
                </Button>
              </span>
            )}
            <Button nativeButton={false} variant="outline" size="sm" render={<a href="/challenge/record" />}>
              我的战绩
            </Button>
            <Link href="/" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
              回到看盘
            </Link>
          </div>
        </div>
        <p className="mt-3 max-w-3xl text-sm leading-6 text-muted-foreground">
          随机抽一天、一只股票，日期、名称和代码都藏起来。100 万元本金，20 个交易日，每天收盘选择买入、卖出或下一天。
          T+1、手续费、分红送配照常，收盘涨停买不进、收盘跌停卖不出。走完 20 天揭晓答案。
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => start(randomGameId())} disabled={busy}>
            新开一局
          </Button>
          <Input
            value={codeInput}
            onChange={(event) => setCodeInput(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && enterCode()}
            placeholder="输入局号，和朋友玩同一局"
            className="h-8 w-56 bg-card"
            aria-label="局号"
          />
          <Button size="sm" variant="outline" onClick={enterCode} disabled={busy}>
            开始
          </Button>
          {saved && (
            <span className="ml-auto flex items-center gap-2 text-sm">
              局号
              <span className="font-mono text-base tracking-widest">{saved.id}</span>
              <Button size="xs" variant="outline" onClick={copyId}>
                {copied ? "已复制" : "复制"}
              </Button>
            </span>
          )}
        </div>
      </header>

      {error && (
        <p className="mt-4 border border-up/40 bg-card px-4 py-3 text-sm text-up" role="alert">
          {error}
        </p>
      )}

      {!view && !busy && (
        <div className="mt-10 text-center text-muted-foreground" style={{ fontFamily: KAI }}>
          <p className="text-2xl">点「新开一局」开始，或者输入朋友给的局号。</p>
        </div>
      )}

      {view && account && today && (
        <>
          {reveal && (
            <section className="mt-6 border border-foreground/70 bg-card px-5 py-4" aria-label="结算">
              <p className="text-sm text-muted-foreground">
                {reveal.startDate} 至 {reveal.endDate}，共 {holdDays} 个交易日
              </p>
              <h2 className="mt-1 text-3xl" style={{ fontFamily: KAI }}>
                {reveal.name}
                <span className="ml-3 font-mono text-xl text-muted-foreground">{reveal.code}</span>
              </h2>
              <div className="mt-4 grid gap-4 sm:grid-cols-3">
                <Stat label="你的收益" value={reveal.playerReturn} strong />
                <Stat
                  label={`开局买入持有${reveal.holdNotional > 1_000_000 ? `（100 万买不起一手，按 ${reveal.holdNotional / 10_000} 万测算）` : ""}`}
                  value={reveal.holdReturn}
                />
                <Stat label="同期沪深300全收益" value={reveal.benchReturn} />
              </div>
              {reveal.holdBlockedAtOpen && (
                <p className="mt-2 text-xs text-muted-foreground">开局日收盘涨停，实际买不进；持有收益按开局日收盘价假设买入计算。</p>
              )}
              <LeaderboardBlock
                board={board}
                state={boardState}
                error={boardError}
                open={boardOpen}
                onToggle={() => setBoardOpen((v) => !v)}
                onRetry={retryBoard}
                replay={Boolean(replayId)}
              />
              <div className="mt-4">
                <ShareGameButton
                  payload={payloadFromView(view, board?.me.rank ?? null, board?.me.total ?? null)}
                  disabled={busy}
                />
              </div>
            </section>
          )}

          <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
            <section className="border border-border bg-card p-3">
              <div className="mb-2 flex items-baseline justify-between px-1">
                <p className="text-lg" style={{ fontFamily: KAI }}>
                  {finished ? "复盘" : today.t === 0 ? "开局日" : `持有期第 ${today.t} 天`}
                  <span className="ml-2 text-sm text-muted-foreground">
                    {today.t} / {holdDays}
                  </span>
                </p>
                <p className="text-xs text-muted-foreground">不复权日 K · 红涨绿跌 · 灰线 5 日 · 蓝线 20 日</p>
              </div>
              <KlineChart bars={chartBars} volumeKnown markers={chartMarkers} initialVisibleBars={INITIAL_VISIBLE_BARS} />
            </section>

            <aside className="flex flex-col gap-4">
              <section className="border border-border bg-card p-4">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm text-muted-foreground">今日收盘</p>
                  <StatusBadge suspended={today.suspended} limitUp={today.limitUp} limitDown={today.limitDown} />
                </div>
                <p className={cn("mt-1 text-3xl tabular-nums", toneClass(today.pct))}>
                  {formatNumber(today.close)}
                  {today.pct != null && <span className="ml-2 text-base">{formatPct(today.pct)}</span>}
                </p>
                {today.limitUpPrice != null && today.limitDownPrice != null && (
                  <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                    涨停价 {formatNumber(today.limitUpPrice)} · 跌停价 {formatNumber(today.limitDownPrice)} · 限制 ±
                    {Math.round(today.limitPct * 100)}%
                  </p>
                )}
              </section>

              <section className="border border-border bg-card p-4 text-sm">
                <Row label="总资产" value={formatNumber(account.equity)} />
                <Row label="收益" value={formatPct(account.returnPct)} className={toneClass(account.returnPct)} />
                <Row label="现金" value={formatNumber(account.cash)} />
                <Row label="持股" value={`${account.shares} 股（可卖 ${account.sellable}）`} />
                {account.costPrice != null && <Row label="成本价" value={formatNumber(account.costPrice, 3)} />}
                <Row label="市值" value={formatNumber(account.marketValue)} />
              </section>

              {!finished && (
                <section className="border border-border bg-card p-4">
                  <div className="flex items-center gap-2">
                    <Input
                      value={lots}
                      onChange={(event) => setLots(event.target.value.replace(/[^0-9]/g, ""))}
                      className="h-8 w-20 bg-background text-right tabular-nums"
                      aria-label="手数"
                      inputMode="numeric"
                    />
                    <span className="text-sm">手</span>
                    <span className="ml-auto text-xs text-muted-foreground">
                      可买 {account.maxBuyLots} · 可卖 {account.maxSellLots}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {QUICK.map((item) => (
                      <Button
                        key={`b${item.label}`}
                        size="xs"
                        variant="outline"
                        disabled={account.maxBuyLots < 1}
                        onClick={() => setLots(String(quickLots(account.maxBuyLots, item.value)))}
                      >
                        买{item.label}
                      </Button>
                    ))}
                    {QUICK.map((item) => (
                      <Button
                        key={`s${item.label}`}
                        size="xs"
                        variant="outline"
                        disabled={account.maxSellLots < 1}
                        onClick={() => setLots(String(quickLots(account.maxSellLots, item.value)))}
                      >
                        卖{item.label}
                      </Button>
                    ))}
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <Button className="bg-up text-white hover:bg-up/90" disabled={busy || today.suspended} onClick={() => trade("buy")}>
                      买入
                    </Button>
                    <Button className="bg-down text-white hover:bg-down/90" disabled={busy || today.suspended} onClick={() => trade("sell")}>
                      卖出
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={advance}>
                      {atEnd ? "结算揭晓" : "下一天"}
                    </Button>
                  </div>
                  {notice && (
                    <p className={cn("mt-2 text-sm", notice.includes("没有成交") ? "text-up" : "text-muted-foreground")} role="status">
                      {notice}
                    </p>
                  )}
                  <p className="mt-2 text-xs leading-5 text-muted-foreground">
                    按当天收盘价成交，100 股一手，佣金万五，卖出另收印花税万五。当天买入的要到下一个交易日才能卖。
                  </p>
                </section>
              )}

              {finished && (
                <Button onClick={() => start(randomGameId())} disabled={busy}>
                  再来一局
                </Button>
              )}

              <section className="border border-border bg-card p-4 text-sm">
                <p className="mb-2 text-muted-foreground">流水</p>
                {view.ledger.length === 0 && <p className="text-xs text-muted-foreground">还没有成交。</p>}
                <ul className="space-y-1">
                  {view.ledger.map((item, i) => (
                    <li key={i} className="flex justify-between gap-2 tabular-nums">
                      <span className="text-muted-foreground">
                        {reveal ? reveal.ledgerDates[i] : dayLabel(item.t)}
                      </span>
                      <span className={item.kind === "buy" ? "text-up" : item.kind === "sell" ? "text-down" : ""}>
                        {KIND_LABEL[item.kind]}
                      </span>
                      <span>{ledgerText(item)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            </aside>
          </div>
        </>
      )}

      {nicknameOpen && (
        <NicknameDialog
          initial={nickname ?? ""}
          required={!nickname}
          onSave={saveNickname}
          onCancel={() => setNicknameOpen(false)}
        />
      )}
      {pendingStart && (
        <ConfirmStartDialog
          startId={pendingStart.id}
          currentId={pendingStart.currentId}
          onConfirm={() => start(pendingStart.id, true)}
          onCancel={() => {
            setPendingStart(null);
            clearChallengeQuery();
          }}
        />
      )}
    </div>
  );
}

function LeaderboardBlock({
  board,
  state,
  error,
  open,
  onToggle,
  onRetry,
  replay,
}: {
  board: BoardView | null;
  state: "idle" | "loading" | "off" | "failed";
  error: string | null;
  open: boolean;
  onToggle: () => void;
  onRetry: () => void;
  replay: boolean;
}) {
  if (state === "off") return null;
  if (!board) {
    if (state === "failed") {
      return (
        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border pt-3 text-sm">
          <span className="text-up">成绩没有提交成功：{error}</span>
          <Button size="xs" variant="outline" onClick={onRetry}>
            重试
          </Button>
        </div>
      );
    }
    if (state === "loading") {
      return <p className="mt-4 border-t border-border pt-3 text-sm text-muted-foreground">正在提交成绩……</p>;
    }
    return null;
  }
  const { me, top, total } = board;
  const beaten = me.beatenPct == null ? null : Math.round(me.beatenPct * 1000) / 10;
  return (
    <div className="mt-4 border-t border-border pt-3" aria-label="本局号排名">
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <p className="text-lg" style={{ fontFamily: KAI }}>
          本局号第 <span className="font-mono text-2xl tabular-nums">{me.rank}</span> 名
          <span className="ml-1 text-sm text-muted-foreground">/ {total} 人</span>
        </p>
        <p className="text-base" style={{ fontFamily: KAI }}>
          {beaten == null ? "你是这个局号的第一位玩家" : `你跑赢了 ${beaten}% 的玩家`}
        </p>
        <Button size="sm" variant="outline" className="ml-auto" onClick={onToggle}>
          {open ? "收起排行榜" : `查看前 ${Math.min(top.length, 10)} 名`}
        </Button>
      </div>
      {board.inserted === false && !replay && (
        <p className="mt-1 text-xs text-muted-foreground">这个局号你已经提交过成绩，排名按第一次提交的结果计算。</p>
      )}
      {open && (
        <table className="mt-3 w-full max-w-2xl text-sm tabular-nums">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1 pr-3 font-normal">名次</th>
              <th className="py-1 pr-3 font-normal">昵称</th>
              <th className="py-1 pr-3 text-right font-normal">收益</th>
              <th className="py-1 pr-3 text-right font-normal">买入持有</th>
              <th className="py-1 text-right font-normal">成交笔数</th>
            </tr>
          </thead>
          <tbody>
            {top.map((row) => (
              <tr key={`${row.rank}-${row.nickname}-${row.playerReturn}`} className={cn("border-t border-border/60", row.isMe && "bg-muted font-medium")}>
                <td className="py-1 pr-3">{row.rank}</td>
                <td className="py-1 pr-3">
                  {row.nickname}
                  {row.isMe && <span className="ml-1 text-xs text-muted-foreground">（你）</span>}
                </td>
                <td className={cn("py-1 pr-3 text-right", toneClass(row.playerReturn))}>{formatPct(row.playerReturn)}</td>
                <td className={cn("py-1 pr-3 text-right", toneClass(row.holdReturn))}>
                  {row.holdReturn == null ? "—" : formatPct(row.holdReturn)}
                </td>
                <td className="py-1 text-right">{row.tradeCount}</td>
              </tr>
            ))}
            {!top.some((row) => row.isMe) && (
              <tr className="border-t border-dashed border-border bg-muted font-medium">
                <td className="py-1 pr-3">{me.rank}</td>
                <td className="py-1 pr-3">
                  你<span className="ml-1 text-xs text-muted-foreground">（榜外）</span>
                </td>
                <td className={cn("py-1 pr-3 text-right", toneClass(me.playerReturn))}>{formatPct(me.playerReturn)}</td>
                <td className={cn("py-1 pr-3 text-right", toneClass(me.holdReturn))}>
                  {me.holdReturn == null ? "—" : formatPct(me.holdReturn)}
                </td>
                <td className="py-1 text-right">{me.tradeCount}</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

function NicknameDialog({
  initial,
  required,
  onSave,
  onCancel,
}: {
  initial: string;
  required: boolean;
  onSave: (value: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    setSaving(true);
    setMessage(null);
    const problem = await onSave(value);
    setSaving(false);
    if (problem) setMessage(problem);
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4" role="dialog" aria-modal="true" aria-label="设置昵称">
      <div className="w-full max-w-sm border border-foreground/70 bg-card p-5">
        <h2 className="text-2xl" style={{ fontFamily: KAI }}>
          {required ? "先起个昵称" : "修改昵称"}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          昵称会出现在每个局号的排行榜上。不需要注册登录，成绩记在这台设备上。
        </p>
        <Input
          autoFocus
          value={value}
          maxLength={NICKNAME_MAX * 2}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && void submit()}
          placeholder={`1–${NICKNAME_MAX} 个字，汉字、字母、数字`}
          className="mt-3 bg-card"
          aria-label="昵称"
        />
        {message && (
          <p className="mt-2 text-sm text-up" role="alert">
            {message}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          {!required && (
            <Button size="sm" variant="outline" onClick={onCancel} disabled={saving}>
              取消
            </Button>
          )}
          <Button size="sm" onClick={() => void submit()} disabled={saving}>
            确定
          </Button>
        </div>
      </div>
    </div>
  );
}

function ledgerText(item: LedgerItem): string {
  switch (item.kind) {
    case "buy":
    case "sell":
      return `${item.shares / 100} 手 @ ${formatNumber(item.price)}`;
    case "dividend":
      return `现金 +${formatNumber(item.amount - item.fee)}${item.fee > 0 ? `（扣税 ${formatNumber(item.fee)}）` : ""}`;
    case "bonus":
      return `股数 +${item.shares}`;
    case "rights":
      return item.note ?? `股数 +${item.shares}，现金 -${formatNumber(item.amount)}`;
  }
}

function Stat({ label, value, strong }: { label: string; value: number | null; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("tabular-nums", strong ? "text-4xl" : "text-3xl", toneClass(value))} style={{ fontFamily: KAI }}>
        {value == null ? "—" : formatPct(value)}
      </p>
    </div>
  );
}

function Row({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className="flex justify-between py-0.5">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn("tabular-nums", className)}>{value}</span>
    </div>
  );
}

function StatusBadge({ suspended, limitUp, limitDown }: { suspended: boolean; limitUp: boolean; limitDown: boolean }) {
  if (suspended) return <span className="border border-border px-1.5 text-xs text-muted-foreground">停牌</span>;
  if (limitUp) return <span className="bg-up px-1.5 text-xs text-white">收盘涨停 · 买不进</span>;
  if (limitDown) return <span className="bg-down px-1.5 text-xs text-white">收盘跌停 · 卖不出</span>;
  return null;
}
