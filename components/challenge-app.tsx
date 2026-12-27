"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KlineChart, type KlineMarker, type SubIndicator } from "@/components/kline-chart";
import { normalizeGameId, randomGameId } from "@/lib/challenge/id";
import {
  adoptAccount,
  clearPendingMerge,
  fetchBoard,
  fetchMe,
  fetchReplay,
  loadPlayer,
  logoutAccount,
  mergeAccount,
  pendingMergeFrom,
  renameAccountOnServer,
  renameOnServer,
  resetPlayer,
  savePlayer,
  submitScore,
  type AccountInfo,
  type MergePlan,
  type Player,
} from "@/lib/challenge/client";
import { AuthDialog, DeviceLinkDialog, LoginCodeDialog, LogoutDialog, MergeDialog } from "@/components/challenge-account";
import { ChallengeCurveDialog } from "@/components/challenge-analytics";
import { MarginTradePanel } from "@/components/margin-trade-panel";
import { ConfirmStartDialog, ShareGameButton, payloadFromView } from "@/components/challenge-share";
import { decideBoot, parseModeParam, shareGameUrl } from "@/lib/challenge/share";
import { validateNickname } from "@/lib/challenge/nickname";
import { NICKNAME_MAX, type BoardView, type ScoreMode } from "@/lib/challenge/score-types";
import type { ChallengeOrder, ChallengeSide, ChallengeView, LedgerItem, MarginView } from "@/lib/challenge/game";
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
  /** 普通 / 两融；旧存档没有这个字段，按普通 */
  mode?: ScoreMode;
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
    body: JSON.stringify({ id: saved.id, step: saved.step, orders: saved.orders, token: saved.token, reveal, mode: saved.mode ?? "normal" }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.message ?? "读取失败。");
  return body as ChallengeView;
}

const SIDE_LABEL: Record<ChallengeSide, string> = {
  buy: "买入",
  sell: "卖出",
  margin_buy: "融资买入",
  short: "融券卖出",
  cover: "买券还券",
};

const MARKER_SPEC: Partial<Record<LedgerItem["kind"], { side: KlineMarker["side"]; text: string }>> = {
  buy: { side: "buy", text: "B" },
  sell: { side: "sell", text: "S" },
  margin_buy: { side: "buy", text: "B" },
  short: { side: "sell", text: "S" },
  cover: { side: "buy", text: "B" },
  liq_sell: { side: "liq", text: "S" },
  liq_cover: { side: "liq", text: "B" },
};

const LEDGER_TONE: Partial<Record<LedgerItem["kind"], string>> = {
  buy: "text-up",
  margin_buy: "text-up",
  cover: "text-up",
  sell: "text-down",
  short: "text-down",
  liq_sell: "font-medium text-foreground",
  liq_cover: "font-medium text-foreground",
  liq_blocked: "text-muted-foreground",
};

const KIND_LABEL: Record<LedgerItem["kind"], string> = {
  buy: "买入",
  sell: "卖出",
  dividend: "分红到账",
  bonus: "送转到账",
  rights: "配股",
  margin_buy: "融资买入",
  short: "融券卖出",
  cover: "买券还券",
  liq_sell: "强平卖出",
  liq_cover: "强平买券",
  liq_blocked: "强平顺延",
};

const MARGIN_RULES = [
  "本金 100 万，现金不足部分自动融资；多头市值上限为净资产 2 倍，融券上限 1 倍，不可同时持有多空仓位。",
  "融资按余额年息 7%，融券按卖出金额年息 9%，按 365 天自然日计息并计入负债。",
  "维持担保比例收盘低于 130% 触发全仓强平，遇停牌或涨跌停顺延，第 20 天结算日不强平。",
  "沿用 T+1、涨跌停限制及普通模式税费；分红送转照常，融券期间需补偿现金分红及送转股数，配股按放弃处理。",
  "两融与普通模式的排行榜、个人战绩分开统计。",
];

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
  const [linkCopied, setLinkCopied] = useState(false);
  const [player, setPlayer] = useState<Player | null>(null);
  const [nicknameOpen, setNicknameOpen] = useState(false);
  const [board, setBoard] = useState<BoardView | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [curveOpen, setCurveOpen] = useState(false);
  const [boardState, setBoardState] = useState<"idle" | "loading" | "off" | "failed">("idle");
  const [boardError, setBoardError] = useState<string | null>(null);
  const [replayId, setReplayId] = useState<string | null>(null);
  const [pendingStart, setPendingStart] = useState<{ id: string; currentId: string; mode: ScoreMode } | null>(null);
  const [startMode, setStartMode] = useState<ScoreMode>("normal");
  const [subIndicator, setSubIndicator] = useState<SubIndicator>("macd");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [session, setSession] = useState<AccountInfo | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [newCode, setNewCode] = useState<{ name: string; code: string } | null>(null);
  const [merge, setMerge] = useState<{ fromPlayerId: string; plan: MergePlan } | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [nameNotice, setNameNotice] = useState<string | null>(null);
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
    const urlMode = parseModeParam(window.location.search);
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
      setStartMode(urlMode);
      void run({ id, step: 0, orders: [], revealed: false, mode: urlMode }, false, persist);
    };
    if (decision.action === "replay") {
      void (async () => {
        setBusy(true);
        try {
          const stored = await fetchReplay({ id: decision.id, playerId: me.playerId, mode: urlMode });
          setReplayId(decision.id);
          setStartMode(urlMode);
          await run({ id: decision.id, step: 20, orders: stored.orders, revealed: true, token: stored.token, scoreSent: true, mode: urlMode }, true, false);
          const result = await fetchBoard({ id: decision.id, playerId: me.playerId, mode: urlMode }).catch(() => null);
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
      setPendingStart({ id: decision.id, currentId: decision.currentId, mode: urlMode });
      if (existing) {
        setStartMode(existing.mode ?? "normal");
        void run(existing, existing.revealed);
      }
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
    if (decision.action === "resume" && existing) {
      setStartMode(existing.mode ?? "normal");
      void run(existing, existing.revealed);
    }
  }, [run]);

  // 账号：读取会话；有会话但这台设备的玩家标识不是账号的（例如清过浏览器数据），换成账号的再刷新；
  // 登录后若这台设备原来有未注册的玩家标识，问是否合并旧战绩。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const info = await fetchMe().catch(() => null);
      if (cancelled || !info) return;
      setSession(info);
      const local = loadPlayer();
      if (local.playerId !== info.playerId) {
        adoptAccount(info);
        window.location.reload();
        return;
      }
      if (local.nickname !== info.name) {
        const next = { ...local, nickname: info.name };
        savePlayer(next);
        setPlayer(next);
        setNicknameOpen(false);
      }
      const from = pendingMergeFrom();
      if (!from) return;
      if (from === info.playerId) {
        clearPendingMerge();
        return;
      }
      try {
        const result = await mergeAccount({ fromPlayerId: from, dryRun: true });
        if (cancelled) return;
        if (result.plan.total > 0) setMerge({ fromPlayerId: from, plan: result.plan });
        else clearPendingMerge();
      } catch {
        /* 旧玩家已经注册或暂时查不到：这次不提示 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const registered = (info: AccountInfo & { loginCode: string }) => {
    const next = { playerId: info.playerId, nickname: info.name };
    savePlayer(next);
    setPlayer(next);
    setSession({ playerId: info.playerId, name: info.name });
    setAuthOpen(false);
    setNicknameOpen(false);
    setNewCode({ name: info.name, code: info.loginCode });
    setBoard((prev) => (prev ? { ...prev, top: prev.top.map((row) => (row.isMe ? { ...row, nickname: info.name } : row)) } : prev));
    if (boardState === "failed") retryBoard();
  };

  const logout = async (all = false) => {
    setLogoutBusy(true);
    try {
      await logoutAccount(all ? { all: true } : undefined);
    } catch {
      /* 清不掉也照样换成匿名玩家 */
    }
    resetPlayer();
    window.location.reload();
  };

  const doMerge = async () => {
    if (!merge) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      await mergeAccount({ fromPlayerId: merge.fromPlayerId });
      clearPendingMerge();
      window.location.reload();
    } catch (err) {
      setMergeError(err instanceof Error ? err.message : String(err));
      setMergeBusy(false);
    }
  };

  const clearChallengeQuery = () => {
    if (window.location.search) window.history.replaceState(null, "", "/challenge");
  };

  const leaveReplay = () => {
    if (replayId) setReplayId(null);
    clearChallengeQuery();
  };

  const start = (id: string, keepQuery = false, modeOverride?: ScoreMode) => {
    const mode = modeOverride ?? startMode;
    setStartMode(mode);
    setNotice(null);
    setLots("1");
    setBoard(null);
    setBoardOpen(false);
    setBoardState("idle");
    setBoardError(null);
    setPendingStart(null);
    if (replayId) setReplayId(null);
    if (keepQuery) window.history.replaceState(null, "", `/challenge?id=${id}${mode === "margin" ? "&mode=margin" : ""}`);
    else clearChallengeQuery();
    // 先清掉上一局，免得上一局的结算状态在新局加载期间又触发一次排名请求
    setView(null);
    setSaved(null);
    void run({ id, step: 0, orders: [], revealed: false, mode }, false);
  };

  const trade = async (side: ChallengeSide) => {
    if (!saved || !view) return;
    const count = Number(lots);
    if (!Number.isInteger(count) || count < 1) {
      setNotice("手数要填正整数。");
      return;
    }
    const next = { ...saved, orders: [...saved.orders, { step: saved.step, side, lots: count }] };
    const result = await run(next, false);
    if (!result) return;
    const label = SIDE_LABEL[side];
    if (result.rejected) setNotice(`${label}没有成交：${result.rejected.reason}`);
    else setNotice(`${label} ${count} 手，成交价 ${formatNumber(result.today.close)}。`);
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

  const chartWarmupCloses = view?.warmupCloses ?? [];
  const chartWarmupHlc = view?.warmupHlc ?? [];

  const chartMarkers = useMemo<KlineMarker[]>(() => {
    if (!view) return [];
    const grouped = new Map<string, KlineMarker>();
    view.ledger.forEach((item, i) => {
      const spec = MARKER_SPEC[item.kind];
      if (!spec) return;
      const tradeDate = view.reveal ? view.reveal.ledgerDates[i] : `t:${item.t}`;
      const key = `${tradeDate}-${spec.side}-${spec.text}`;
      if (!grouped.has(key)) {
        grouped.set(key, { tradeDate, side: spec.side, text: spec.text });
      }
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

  const copyChallengeLink = async () => {
    if (!saved) return;
    const url = shareGameUrl(saved.id, saved.mode);
    try {
      await navigator.clipboard.writeText(url);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 1800);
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
      ? fetchBoard({ id: saved.id, playerId: player.playerId, mode: saved.mode })
      : submitScore({ id: saved.id, orders: saved.orders, token: saved.token, playerId: player.playerId, nickname, mode: saved.mode });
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
        else if (scoreSent && err && typeof err === "object" && "status" in err && (err as { status: unknown }).status === 403) {
          // 这局的成绩是换身份之前提交的（现在的玩家名下没有）。
          if (pendingMergeFrom()) {
            // 还有旧战绩没处理：合并之后排名自然就有了，先不重复提交
            setBoardState("failed");
            setBoardError("这局成绩在这台设备原来的匿名身份名下。合并旧战绩后会显示排名。");
          } else {
            // 否则用同一份订单和凭证，以当前账号重新提交一次
            const next = { ...saved, scoreSent: false };
            setSaved(next);
            save(next);
            setBoardState("idle");
          }
        } else if (code === "NAME_TAKEN") {
          setBoardState("failed");
          setBoardError(err instanceof Error ? err.message : String(err));
          setNameNotice("这个昵称已被注册用户占用，成绩还没提交。请换一个名字，换好后会自动提交。");
          setNicknameOpen(true);
        } else {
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
      if (session) {
        const info = await renameAccountOnServer({ name: checked.value });
        setSession(info);
      } else {
        await renameOnServer({ playerId: player.playerId, nickname: checked.value });
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      // 成绩榜没开通时昵称先只存在本机
      if (code !== "SCORES_DISABLED" && code !== "SCORES_NOT_READY") return err instanceof Error ? err.message : String(err);
    }
    savePlayer(next);
    setPlayer(next);
    setNicknameOpen(false);
    setNameNotice(null);
    if (boardState === "failed") retryBoard();
    // 改名后排名里的昵称同步刷新
    setBoard((prev) =>
      prev ? { ...prev, top: prev.top.map((row) => (row.isMe ? { ...row, nickname: checked.value } : row)) } : prev,
    );
    return null;
  };

  const account = view?.account;
  const margin = view?.margin;
  const isMargin = view?.mode === "margin";
  // 「我的战绩」按当前页面的模式进入：局内按这一局的模式，未开局按顶部选中的模式。
  const recordMargin = (view || saved ? (view?.mode ?? saved?.mode) : startMode) === "margin";
  const today = view?.today;
  const reveal = view?.reveal;
  const holdDays = view?.holdDays ?? 20;
  const finished = Boolean(reveal);
  const atEnd = (saved?.step ?? 0) >= holdDays;

  return (
    <div className="mx-auto min-h-screen max-w-[1400px] px-3 pb-10 sm:px-6" aria-busy={busy}>
      <header className="border-b border-foreground/80 pt-3 pb-3 sm:pt-6 sm:pb-4">
        <div className="flex flex-wrap items-end justify-between gap-2 sm:gap-4">
          <div>
            <p className="text-[10px] tracking-[0.3em] text-muted-foreground sm:text-xs sm:tracking-[0.35em]">A SHARE · CHALLENGE</p>
            <h1 className="text-3xl leading-none sm:text-5xl" style={{ fontFamily: KAI }}>
              时光盲盒
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-3">
            {nickname && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground sm:text-sm">
                <span className="hidden sm:inline">昵称</span>
                <span className="text-foreground">{nickname}</span>
                <Button size="xs" variant="ghost" onClick={() => setNicknameOpen(true)}>
                  修改
                </Button>
              </span>
            )}
            {session ? (
              <>
                <Button size="xs" className="sm:h-8 sm:px-3 sm:text-sm" variant="outline" onClick={() => setLinkOpen(true)}>
                  登录新设备
                </Button>
                <Button size="xs" className="sm:h-8 sm:px-3 sm:text-sm" variant="outline" onClick={() => setLogoutOpen(true)}>
                  退出
                </Button>
              </>
            ) : (
              player && (
                <Button size="xs" className="sm:h-8 sm:px-3 sm:text-sm" variant="outline" onClick={() => setAuthOpen(true)}>
                  注册 / 登录
                </Button>
              )
            )}
            <Button
              nativeButton={false}
              variant="outline"
              size="xs"
              className="sm:h-8 sm:px-3 sm:text-sm"
              render={<a href={recordMargin ? "/challenge/record?mode=margin" : "/challenge/record"} />}
            >
              我的战绩
            </Button>
            <Link href="/" className="text-xs text-muted-foreground underline-offset-4 hover:underline sm:text-sm">
              回到看盘
            </Link>
          </div>
        </div>
        <p className={cn("mt-2.5 max-w-3xl text-xs leading-5 text-muted-foreground sm:mt-3 sm:text-sm sm:leading-6", view && "hidden sm:block")}>
          随机抽一天、一只股票，日期、名称和代码都藏起来。100 万元本金，20 个交易日，每天收盘选择买入、卖出或下一天。
          T+1、手续费、分红送配照常，收盘涨停买不进、收盘跌停卖不出。走完 20 天揭晓答案。
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-1.5 sm:mt-4 sm:gap-2">
          <div className="flex items-center gap-1" role="radiogroup" aria-label="模式">
            {(["normal", "margin"] as const).map((item) => (
              <Button
                key={item}
                size="sm"
                role="radio"
                aria-checked={startMode === item}
                variant={startMode === item ? "default" : "outline"}
                onClick={() => setStartMode(item)}
                disabled={busy}
              >
                {item === "normal" ? "普通" : "两融"}
              </Button>
            ))}
          </div>
          <Button size="sm" onClick={() => start(randomGameId())} disabled={busy}>
            新开一局
          </Button>
          <Input
            value={codeInput}
            onChange={(event) => setCodeInput(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && enterCode()}
            placeholder="输入局号"
            className="h-8 w-32 bg-card text-base sm:w-56 sm:text-sm"
            aria-label="局号"
          />
          <Button size="sm" variant="outline" onClick={enterCode} disabled={busy}>
            开始
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRulesOpen((v) => !v)} aria-expanded={rulesOpen}>
            {rulesOpen ? "收起规则" : "两融规则"}
          </Button>
          {saved && (
            <span className="flex items-center gap-1.5 text-xs sm:ml-auto sm:gap-2 sm:text-sm">
              {saved.mode === "margin" && <span className="bg-foreground px-1.5 text-[11px] text-background sm:text-xs">两融</span>}
              局号
              <span className="font-mono text-sm tracking-widest sm:text-base">{saved.id}</span>
              <Button size="xs" variant="outline" onClick={copyId}>
                {copied ? "已复制" : "复制局号"}
              </Button>
              <Button size="xs" variant="outline" onClick={copyChallengeLink} title="复制带局号与模式的链接发给好友同题 PK">
                {linkCopied ? "已复制链接" : "复制挑战链接"}
              </Button>
            </span>
          )}
        </div>
        {(rulesOpen || (startMode === "margin" && !view)) && (
          <section className="mt-3 max-w-4xl border border-border bg-card px-4 py-3 text-sm leading-6" aria-label="两融规则">
            <p className="mb-1 text-base" style={{ fontFamily: KAI }}>
              两融规则
            </p>
            <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
              {MARGIN_RULES.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ol>
          </section>
        )}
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
                {isMargin && <span className="mr-2 bg-foreground px-1.5 text-xs text-background">两融</span>}
                {reveal.startDate} 至 {reveal.endDate}，共 {holdDays} 个交易日
              </p>
              <h2 className="mt-1 text-3xl" style={{ fontFamily: KAI }}>
                {reveal.name}
                <span className="ml-3 font-mono text-xl text-muted-foreground">{reveal.code}</span>
              </h2>
              <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Stat label="你的收益" value={reveal.playerReturn} strong />
                <Stat label="最大回撤" value={reveal.curve?.maxDrawdown ?? null} />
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
                margin={isMargin}
              />
              <div className="mt-4 flex flex-wrap items-center gap-2">
                {reveal.curve && (
                  <Button type="button" variant="outline" size="sm" onClick={() => setCurveOpen(true)}>
                    收益曲线
                  </Button>
                )}
                <ShareGameButton
                  payload={payloadFromView(view, board?.me.rank ?? null, board?.me.total ?? null)}
                  disabled={busy}
                />
                <Button type="button" variant="outline" size="sm" onClick={copyChallengeLink} disabled={busy}>
                  {linkCopied ? "已复制链接" : "复制同局挑战链接"}
                </Button>
              </div>
              <ChallengeCurveDialog
                open={curveOpen}
                onOpenChange={setCurveOpen}
                target={
                  reveal.curve
                    ? {
                        gameId: view.id,
                        mode: isMargin ? "margin" : "normal",
                        rank: board?.me.rank ?? null,
                        total: board?.total ?? null,
                        beatenPct: board?.me.beatenPct ?? null,
                        reveal,
                      }
                    : null
                }
              />
            </section>
          )}

          <div className="mt-3 grid items-start gap-3 sm:mt-6 sm:gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
            <section className="min-w-0 border border-border bg-card p-2.5 sm:p-3 lg:col-start-1 lg:row-start-1">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1 sm:mb-2">
                <p className="text-base sm:text-lg" style={{ fontFamily: KAI }}>
                  {finished ? "复盘" : today.t === 0 ? "开局日" : `持有期第 ${today.t} 天`}
                  <span className="ml-2 text-xs text-muted-foreground sm:text-sm">
                    {today.t} / {holdDays}
                  </span>
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[11px] text-muted-foreground sm:text-xs">
                    <span className="hidden sm:inline">不复权日 K · 红涨绿跌 · </span>
                    {subIndicator === "macd"
                      ? "灰 MA5 · 橙 MA10 · 蓝 MA20 · MACD"
                      : "灰 MA5 · 橙 MA10 · 蓝 MA20 · 棕 K · 蓝 D · 紫 J"}
                  </p>
                  <div className="flex items-center gap-1" role="radiogroup" aria-label="副图指标">
                    {(["macd", "kdj"] as const).map((item) => (
                      <Button
                        key={item}
                        size="xs"
                        role="radio"
                        aria-checked={subIndicator === item}
                        variant={subIndicator === item ? "default" : "outline"}
                        onClick={() => setSubIndicator(item)}
                      >
                        {item.toUpperCase()}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
              <KlineChart
                bars={chartBars}
                volumeKnown
                markers={chartMarkers}
                initialVisibleBars={INITIAL_VISIBLE_BARS}
                warmupCloses={chartWarmupCloses}
                warmupHlc={chartWarmupHlc}
                subIndicator={subIndicator}
                heightClassName="h-[310px] sm:h-[460px] lg:h-[540px]"
              />
            </section>

            <aside className="flex flex-col gap-3 sm:gap-4 lg:col-start-2 lg:row-start-1 lg:row-span-2">
              <section className="border border-border bg-card p-3 sm:p-4">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="text-xs text-muted-foreground sm:text-sm">今日收盘</p>
                  <StatusBadge suspended={today.suspended} limitUp={today.limitUp} limitDown={today.limitDown} />
                </div>
                <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-3 sm:mt-1 sm:block">
                  <p className={cn("text-2xl tabular-nums sm:text-3xl", toneClass(today.pct))}>
                    {formatNumber(today.close)}
                    {today.pct != null && <span className="ml-2 text-sm sm:text-base">{formatPct(today.pct)}</span>}
                  </p>
                  {today.limitUpPrice != null && today.limitDownPrice != null && (
                    <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums sm:mt-1 sm:text-xs">
                      涨停 {formatNumber(today.limitUpPrice)} · 跌停 {formatNumber(today.limitDownPrice)} · ±
                      {Math.round(today.limitPct * 100)}%
                    </p>
                  )}
                </div>
                {/* 手机端专属 1 行资产速览：不用滑到下方账户卡片就能边看图边下单 */}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-border/60 pt-2 text-xs tabular-nums lg:hidden">
                  <span>
                    <span className="text-muted-foreground">资产 </span>
                    {formatNumber(account.equity / 10000, 2)}万
                  </span>
                  <span className={toneClass(account.returnPct)}>{formatPct(account.returnPct)}</span>
                  <span>
                    <span className="text-muted-foreground">持仓 </span>
                    {account.shares > 0
                      ? `${account.shares / 100}手`
                      : margin && margin.shortShares > 0
                        ? `融券${margin.shortShares / 100}手`
                        : "空仓"}
                  </span>
                  {margin && margin.leverage != null && margin.leverage > 0 && (
                    <span className={margin.liquidationRisk ? "font-medium text-up" : "text-muted-foreground"}>
                      杠杆 {margin.leverage.toFixed(2)}×
                    </span>
                  )}
                </div>
              </section>

              {!finished &&
                (isMargin && margin ? (
                  <MarginTradePanel
                    lots={lots}
                    onLotsChange={setLots}
                    account={account}
                    margin={margin}
                    today={today}
                    busy={busy}
                    atEnd={atEnd}
                    notice={notice}
                    onTrade={(side) => void trade(side)}
                    onAdvance={() => void advance()}
                  />
                ) : (
                  <section className="border border-border bg-card p-3 sm:p-4">
                    <div className="flex items-center gap-2">
                      <Input
                        value={lots}
                        onChange={(event) => setLots(event.target.value.replace(/[^0-9]/g, ""))}
                        className="h-9 w-24 bg-background text-right text-base tabular-nums sm:h-8 sm:w-20 sm:text-sm"
                        aria-label="手数"
                        inputMode="numeric"
                      />
                      <span className="text-sm">手</span>
                      <span className="ml-auto text-xs text-muted-foreground">
                        可买 {account.maxBuyLots} · 可卖 {account.maxSellLots}
                      </span>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap">
                      {QUICK.map((item) => (
                        <Button
                          key={`b${item.label}`}
                          size="xs"
                          variant="outline"
                          className="h-8 sm:h-6"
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
                          className="h-8 sm:h-6"
                          disabled={account.maxSellLots < 1}
                          onClick={() => setLots(String(quickLots(account.maxSellLots, item.value)))}
                        >
                          卖{item.label}
                        </Button>
                      ))}
                    </div>
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      <Button className="h-10 bg-up text-white hover:bg-up/90 sm:h-9" disabled={busy || today.suspended} onClick={() => trade("buy")}>
                        买入
                      </Button>
                      <Button className="h-10 bg-down text-white hover:bg-down/90 sm:h-9" disabled={busy || today.suspended} onClick={() => trade("sell")}>
                        卖出
                      </Button>
                      <Button className="h-10 sm:h-9" variant="outline" disabled={busy} onClick={advance}>
                        {atEnd ? "结算揭晓" : "下一天"}
                      </Button>
                    </div>
                    {notice && (
                      <p className={cn("mt-2 text-sm", notice.includes("没有成交") ? "text-up" : "text-muted-foreground")} role="status">
                        {notice}
                      </p>
                    )}
                  </section>
                ))}

              {finished && (
                <Button className="h-10 sm:h-9" onClick={() => start(randomGameId())} disabled={busy}>
                  再来一局
                </Button>
              )}

              <section className="border border-border bg-card p-3 text-sm sm:p-4">
                <p className="mb-2 text-muted-foreground">流水</p>
                {view.ledger.length === 0 && <p className="text-xs text-muted-foreground">还没有成交。</p>}
                <ul className="space-y-1">
                  {view.ledger.map((item, i) => (
                    <li key={i} className="tabular-nums">
                      <div className="flex justify-between gap-2">
                        <span className="text-muted-foreground">
                          {reveal ? reveal.ledgerDates[i] : dayLabel(item.t)}
                        </span>
                        <span className={LEDGER_TONE[item.kind] ?? ""}>
                          {KIND_LABEL[item.kind]}
                        </span>
                        <span>{ledgerText(item)}</span>
                      </div>
                      {item.note && item.kind !== "rights" && item.kind !== "liq_blocked" && item.kind !== "dividend" && (
                        <p className="text-right text-xs text-muted-foreground">{item.note}</p>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            </aside>

            <div className={cn("grid min-w-0 gap-3 sm:gap-4 lg:col-start-1 lg:row-start-2", margin && "md:grid-cols-2")}>
              <section className="border border-border bg-card p-3 text-sm sm:p-4" aria-label="账户概览">
                <p className="mb-1 text-muted-foreground">账户概览</p>
                <div className={cn(!margin && "grid gap-x-8 sm:grid-cols-2")}>
                  <Row label="总资产" value={formatNumber(account.equity)} />
                  <Row label="收益" value={formatPct(account.returnPct)} className={toneClass(account.returnPct)} />
                  <Row label="现金" value={formatNumber(account.cash)} />
                  <Row label="持股" value={`${account.shares} 股（可卖 ${account.sellable}）`} />
                  {account.costPrice != null && <Row label="成本价" value={formatNumber(account.costPrice, 3)} />}
                  <Row label="市值" value={formatNumber(account.marketValue)} />
                </div>
              </section>

              {margin && <MarginPanel margin={margin} />}
            </div>
          </div>
        </>
      )}

      {nicknameOpen && (
        <NicknameDialog
          initial={nickname ?? ""}
          required={!nickname}
          registered={Boolean(session)}
          notice={nameNotice}
          onSave={saveNickname}
          onCancel={() => {
            setNicknameOpen(false);
            setNameNotice(null);
          }}
        />
      )}
      {authOpen && player && <AuthDialog player={player} onRegistered={registered} onClose={() => setAuthOpen(false)} />}
      {newCode && <LoginCodeDialog name={newCode.name} code={newCode.code} onDone={() => setNewCode(null)} />}
      {linkOpen && <DeviceLinkDialog onClose={() => setLinkOpen(false)} />}
      {logoutOpen && session && (
        <LogoutDialog
          name={session.name}
          busy={logoutBusy}
          onLogoutLocal={() => void logout(false)}
          onLogoutAll={() => void logout(true)}
          onClose={() => setLogoutOpen(false)}
        />
      )}
      {merge && session && (
        <MergeDialog
          name={session.name}
          plan={merge.plan}
          busy={mergeBusy}
          error={mergeError}
          onMerge={() => void doMerge()}
          onLater={() => setMerge(null)}
          onNever={() => {
            clearPendingMerge();
            setMerge(null);
          }}
        />
      )}
      {pendingStart && (
        <ConfirmStartDialog
          startId={pendingStart.id}
          currentId={pendingStart.currentId}
          onConfirm={() => start(pendingStart.id, true, pendingStart.mode)}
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
  margin,
}: {
  margin: boolean;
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
          {margin ? "两融榜 · " : ""}本局号第 <span className="font-mono text-2xl tabular-nums">{me.rank}</span> 名
          <span className="ml-1 text-sm text-muted-foreground">/ {total} 人</span>
        </p>
        <p className="text-base" style={{ fontFamily: KAI }}>
          {beaten == null ? `你是这个局号${margin ? "两融榜" : ""}的第一位玩家` : `你跑赢了 ${beaten}% 的玩家`}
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
  registered,
  notice,
  onSave,
  onCancel,
}: {
  initial: string;
  required: boolean;
  registered: boolean;
  notice: string | null;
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
          {registered
            ? "ID 全站唯一，不区分大小写，没被别人占用才能改。改名后排行榜上显示新名字，战绩不变。"
            : "昵称会出现在每个局号的排行榜上。不需要注册登录，成绩记在这台设备上；注册后 ID 全站唯一，还能换设备登录。"}
        </p>
        {notice && (
          <p className="mt-2 text-sm text-up" role="status">
            {notice}
          </p>
        )}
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
    case "margin_buy":
    case "short":
    case "cover":
    case "liq_sell":
    case "liq_cover":
      return `${item.shares / 100} 手 @ ${formatNumber(item.price)}`;
    case "liq_blocked":
      return item.note ?? "强平顺延";
    case "dividend":
      if (item.note) return `现金 ${formatNumber(item.amount)}（${item.note}）`;
      return `现金 +${formatNumber(item.amount - item.fee)}${item.fee > 0 ? `（扣税 ${formatNumber(item.fee)}）` : ""}`;
    case "bonus":
      return item.shares < 0 ? `应还股数 +${-item.shares}` : `股数 +${item.shares}`;
    case "rights":
      return item.note ?? `股数 +${item.shares}，现金 -${formatNumber(item.amount)}`;
  }
}

function MarginPanel({ margin }: { margin: MarginView }) {
  const ratioText = margin.ratio == null ? "无负债" : `${(margin.ratio * 100).toFixed(1)}%`;
  const debt = margin.loan + margin.interestFinance + margin.interestShort + margin.shortMarketValue;
  return (
    <section
      className={cn("border bg-card p-4 text-sm", margin.liquidationRisk ? "border-up" : "border-border")}
      aria-label="两融账户"
    >
      <p className="mb-1 text-muted-foreground">两融账户</p>
      <Row label="融资负债" value={formatNumber(margin.loan)} />
      <Row label="融资利息（年息 7%）" value={formatNumber(margin.interestFinance)} />
      <Row label="融券数量" value={`${margin.shortShares} 股（可还 ${margin.shortSellable}）`} />
      <Row label="融券市值" value={formatNumber(margin.shortMarketValue)} />
      <Row label="融券利息（年息 9%）" value={formatNumber(margin.interestShort)} />
      <Row label="负债合计" value={formatNumber(debt)} />
      <Row
        label="维持担保比例"
        value={ratioText}
        className={margin.liquidationRisk ? "font-medium text-up" : undefined}
      />
      <Row label="杠杆" value={margin.leverage == null ? "—" : `${margin.leverage.toFixed(2)} 倍`} />
      {margin.liquidationRisk ? (
        <p className="mt-1 text-xs text-up" role="status">
          维持担保比例低于 {Math.round(margin.maintenanceMin * 100)}%，收盘会被强制平仓。
        </p>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">低于 {Math.round(margin.maintenanceMin * 100)}% 收盘强平。</p>
      )}
    </section>
  );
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
