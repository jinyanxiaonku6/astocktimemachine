"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  CareerHistorySection,
  ChallengeCurveDialog,
  GameBoardDialog,
  type CurveDialogTarget,
} from "@/components/challenge-analytics";
import { OverallBoardDialog } from "@/components/challenge-overall-board";
import { ShareGameRowButton, ShareSummaryButton } from "@/components/challenge-share";
import { fetchMyRecord, loadPlayer, setRankingOptInOnServer } from "@/lib/challenge/client";
import type { MyRecordView, ScoreMode } from "@/lib/challenge/score-types";
import { formatPct, toneClass } from "@/lib/format";
import { cn } from "@/lib/utils";

const KAI = '"Kaiti SC","STKaiti","KaiTi","BiauKai","Songti SC","Noto Serif SC",serif';

function pct(value: number | null, digits = 1) {
  return value == null ? "—" : `${(value * 100).toFixed(digits)}%`;
}

function localTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ChallengeRecord({ initialMode = "normal" }: { initialMode?: ScoreMode }) {
  const [data, setData] = useState<MyRecordView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [mode, setMode] = useState<ScoreMode>(initialMode);
  const [curveTarget, setCurveTarget] = useState<CurveDialogTarget | null>(null);
  const [boardTarget, setBoardTarget] = useState<{ gameId: string; stockLabel: string } | null>(null);
  const [rankingOptIn, setRankingOptIn] = useState(false);
  const [optBusy, setOptBusy] = useState(false);
  const [overallOpen, setOverallOpen] = useState(false);
  const [optMessage, setOptMessage] = useState<string | null>(null);

  const toggleOptIn = async () => {
    if (!playerId || optBusy) return;
    setOptBusy(true);
    setOptMessage(null);
    const next = !rankingOptIn;
    try {
      const result = await setRankingOptInOnServer({ playerId, optIn: next });
      setRankingOptIn(result.optIn);
      setData((prev) => (prev ? { ...prev, rankingOptIn: result.optIn } : prev));
      if (!result.optIn) setOverallOpen(false);
    } catch (err) {
      setOptMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setOptBusy(false);
    }
  };

  const switchMode = (next: ScoreMode) => {
    if (next === mode) return;
    setData(null);
    setError(null);
    setMode(next);
    window.history.replaceState(null, "", next === "margin" ? "/challenge/record?mode=margin" : "/challenge/record");
  };

  useEffect(() => {
    const me = loadPlayer();
    setPlayerId(me.playerId);
    let cancelled = false;
    fetchMyRecord({ playerId: me.playerId, mode })
      .then((result) => {
        if (!cancelled) {
          setData({ ...result, nickname: result.nickname ?? me.nickname });
          setRankingOptIn(Boolean(result.rankingOptIn));
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
        if (code === "SCORES_DISABLED" || code === "SCORES_NOT_READY") setOff(true);
        else setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const summary = data?.summary;

  return (
    <div className="mx-auto min-h-screen max-w-[1100px] px-3 pb-10 sm:px-6">
      <header className="border-b border-foreground/80 pt-4 pb-3 sm:pt-6 sm:pb-4">
        <div className="flex flex-wrap items-end justify-between gap-3 sm:gap-4">
          <div>
            <p className="text-[10px] tracking-[0.3em] text-muted-foreground sm:text-xs sm:tracking-[0.35em]">A SHARE · CHALLENGE</p>
            <h1 className="text-3xl leading-none sm:text-5xl" style={{ fontFamily: KAI }}>
              我的战绩
            </h1>
            {data?.nickname && <p className="mt-1.5 text-xs text-muted-foreground sm:mt-2 sm:text-sm">{data.nickname}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {data && (
              <Button
                type="button"
                size="sm"
                variant={rankingOptIn ? "default" : "outline"}
                disabled={optBusy || !playerId}
                onClick={() => void toggleOptIn()}
              >
                {optBusy ? "保存中…" : rankingOptIn ? "已披露战绩" : "披露战绩"}
              </Button>
            )}
            {data && (
              <Button type="button" size="sm" variant="outline" disabled={!playerId} onClick={() => setOverallOpen(true)}>
                总排行榜
              </Button>
            )}
            {data && data.summary.games > 0 && <ShareSummaryButton data={data} />}
            <Button nativeButton={false} variant="outline" size="sm" render={<a href="/challenge" />}>
              回到时光盲盒
            </Button>
            <Link href="/" className="text-xs text-muted-foreground underline-offset-4 hover:underline sm:text-sm">
              回到看盘
            </Link>
          </div>
        </div>
      </header>

      <div className="mt-4 flex items-center gap-2" role="tablist" aria-label="战绩模式">
        {(["normal", "margin"] as const).map((item) => (
          <Button
            key={item}
            size="sm"
            role="tab"
            aria-selected={mode === item}
            variant={mode === item ? "default" : "outline"}
            onClick={() => switchMode(item)}
          >
            {item === "normal" ? "普通" : "两融"}
          </Button>
        ))}
      </div>

      {optMessage && (
        <p className="mt-4 border border-up/40 bg-card px-4 py-3 text-sm text-up" role="alert">
          {optMessage}
        </p>
      )}
      {off && <p className="mt-6 text-muted-foreground">成绩榜暂未开通，战绩还不能记录。</p>}
      {error && (
        <p className="mt-6 border border-up/40 bg-card px-4 py-3 text-sm text-up" role="alert">
          {error}
        </p>
      )}
      {!data && !error && !off && <p className="mt-6 text-muted-foreground">加载中……</p>}

      {data && summary && summary.games === 0 && (
        <p className="mt-10 text-center text-2xl text-muted-foreground" style={{ fontFamily: KAI }}>
          {mode === "margin" ? "还没有两融战绩，去走完一局两融吧。" : "还没有战绩，去走完一局吧。"}
        </p>
      )}

      {data && summary && summary.games > 0 && (
        <>
          <section className="mt-4 border border-foreground/70 bg-card px-4 py-4 sm:mt-6 sm:px-5 sm:py-5" aria-label="战绩汇总">
            <p className="text-xs text-muted-foreground sm:text-sm">跑赢买入持有的局数占比</p>
            <p className="mt-1 text-5xl tabular-nums sm:text-6xl" style={{ fontFamily: KAI }}>
              {pct(summary.beatHoldPct, 0)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground sm:text-sm">
              {summary.holdGames} 局中跑赢 {summary.beatHold} 局
            </p>
            <div className="mt-4 grid grid-cols-2 gap-x-3 gap-y-3 border-t border-border pt-4 sm:mt-5 sm:grid-cols-3 sm:gap-4">
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">平均超额（对买入持有）</p>
                <p className={cn("mt-1 text-xl tabular-nums sm:text-2xl", toneClass(summary.avgExcessVsHold))}>
                  {summary.avgExcessVsHold == null ? "—" : formatPct(summary.avgExcessVsHold)}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">对局数</p>
                <p className="mt-1 text-xl tabular-nums sm:text-2xl">{summary.games}</p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">平均收益</p>
                <p className={cn("mt-1 text-xl tabular-nums sm:text-2xl", toneClass(summary.avgReturn))}>
                  {summary.avgReturn == null ? "—" : formatPct(summary.avgReturn)}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">跨局累计收益（连乘）</p>
                <p className={cn("mt-1 text-xl tabular-nums sm:text-2xl", toneClass(summary.careerCumReturn))}>
                  {summary.careerCumReturn == null ? "—" : formatPct(summary.careerCumReturn)}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">跨局最大回撤</p>
                <p className={cn("mt-1 text-xl tabular-nums sm:text-2xl", toneClass(summary.careerMaxDrawdown))}>
                  {summary.careerMaxDrawdown == null ? "—" : formatPct(summary.careerMaxDrawdown)}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-muted-foreground sm:text-xs">同局排名（多人局）</p>
                {summary.rankedGames > 0 ? (
                  <>
                    <p className="mt-1 text-xl tabular-nums sm:text-2xl">跑赢 {pct(summary.avgBeatenPct, 0)}</p>
                    <p className="mt-0.5 text-[11px] text-muted-foreground sm:text-xs">
                      {summary.rankedGames} 局多人局第 1 名 {summary.firstPlaces} 次
                    </p>
                  </>
                ) : (
                  <p className="mt-1 text-sm text-muted-foreground">暂无多人同局</p>
                )}
              </div>
            </div>
            <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">
              对照沪深300全收益：跑赢 {pct(summary.beatBenchPct, 0)} 的局数，平均超额{" "}
              <span className={toneClass(summary.avgExcessVsBench)}>
                {summary.avgExcessVsBench == null ? "—" : formatPct(summary.avgExcessVsBench)}
              </span>
            </p>
          </section>

          <CareerHistorySection
            history={data.history ?? []}
            cumReturn={summary.careerCumReturn}
            maxDrawdown={summary.careerMaxDrawdown}
            onSelectGame={(pt) =>
              setCurveTarget({
                gameId: pt.gameId,
                mode,
                rank: pt.rank,
                total: pt.total,
              })
            }
          />

          <section className="mt-4 border border-border bg-card p-3 sm:mt-6 sm:p-4" aria-label="对局记录">
            <p className="mb-2 text-xs text-muted-foreground sm:text-sm">
              对局记录{summary.games > data.items.length ? `（最近 ${data.items.length} 局）` : ""}
              <span className="hidden md:inline">，点局号复盘、点排名看榜单、点收益曲线看 20 日回撤</span>
            </p>

            {/* 手机端卡片列表：无需横向滚动，一键直达复盘/榜单/收益曲线/分享 */}
            <ul className="divide-y divide-border/70 md:hidden">
              {data.items.map((item) => {
                const excess = item.holdReturn == null ? null : item.playerReturn - item.holdReturn;
                return (
                  <li key={item.gameId} className="py-3 first:pt-1 last:pb-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{item.stockName}</span>
                        <span className="ml-1.5 font-mono text-xs text-muted-foreground">{item.code}</span>
                        <span className="ml-2 font-mono text-xs tracking-wider text-muted-foreground">{item.gameId}</span>
                      </div>
                      <span className={cn("shrink-0 text-base font-medium tabular-nums", toneClass(item.playerReturn))}>
                        {formatPct(item.playerReturn)}
                      </span>
                    </div>
                    <div className="mt-1.5 grid grid-cols-3 gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground">
                      <span>
                        持有{" "}
                        <span className={toneClass(item.holdReturn)}>
                          {item.holdReturn == null ? "—" : formatPct(item.holdReturn)}
                        </span>
                      </span>
                      <span>
                        超额{" "}
                        <span className={toneClass(excess)}>
                          {excess == null ? "—" : formatPct(excess)}
                        </span>
                      </span>
                      <span className="text-right">
                        沪深300{" "}
                        <span className={toneClass(item.benchReturn)}>
                          {item.benchReturn == null ? "—" : formatPct(item.benchReturn)}
                        </span>
                      </span>
                      <span>开局 {item.startDate}</span>
                      <span>成交 {item.tradeCount} 笔</span>
                      <span className="text-right">第 {item.rank}/{item.total} 名</span>
                    </div>
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <Button
                        nativeButton={false}
                        size="xs"
                        variant="outline"
                        className="h-7 px-2.5"
                        render={<a href={`/challenge?replay=${item.gameId}${mode === "margin" ? "&mode=margin" : ""}`} />}
                      >
                        复盘
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-7 px-2.5"
                        onClick={() =>
                          setBoardTarget({
                            gameId: item.gameId,
                            stockLabel: `${item.stockName} ${item.code} · 开局日 ${item.startDate}`,
                          })
                        }
                      >
                        榜单
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-7 px-2.5"
                        onClick={() =>
                          setCurveTarget({
                            gameId: item.gameId,
                            mode,
                            rank: item.rank,
                            total: item.total,
                          })
                        }
                      >
                        收益曲线
                      </Button>
                      {playerId && (
                        <div className="ml-auto">
                          <ShareGameRowButton item={item} playerId={playerId} mode={mode} />
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            {/* 桌面端完整表格 */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[1020px] text-sm tabular-nums">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="py-1 pr-3 font-normal">局号</th>
                    <th className="py-1 pr-3 font-normal">本局号排名</th>
                    <th className="py-1 pr-3 font-normal">股票</th>
                    <th className="py-1 pr-3 font-normal">开局日</th>
                    <th className="py-1 pr-3 text-right font-normal">我的收益</th>
                    <th className="py-1 pr-3 text-right font-normal">买入持有</th>
                    <th className="py-1 pr-3 text-right font-normal">超额</th>
                    <th className="py-1 pr-3 text-right font-normal">沪深300</th>
                    <th className="py-1 pr-3 text-right font-normal">笔数</th>
                    <th className="py-1 pr-3 text-right font-normal">时间</th>
                    <th className="py-1 pr-2 text-right font-normal">曲线</th>
                    <th className="py-1 text-right font-normal">分享</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => {
                    const excess = item.holdReturn == null ? null : item.playerReturn - item.holdReturn;
                    return (
                      <tr key={item.gameId} className="border-t border-border/60">
                        <td className="py-1.5 pr-3">
                          <a className="font-mono tracking-widest underline underline-offset-4" href={`/challenge?replay=${item.gameId}${mode === "margin" ? "&mode=margin" : ""}`}>
                            {item.gameId}
                          </a>
                        </td>
                        <td className="py-1.5 pr-3 tabular-nums">
                          <button
                            type="button"
                            className="cursor-pointer underline decoration-border underline-offset-4 hover:decoration-foreground"
                            title="查看本局号排行榜"
                            onClick={() =>
                              setBoardTarget({
                                gameId: item.gameId,
                                stockLabel: `${item.stockName} ${item.code} · 开局日 ${item.startDate}`,
                              })
                            }
                          >
                            第 {item.rank} / {item.total}
                          </button>
                        </td>
                        <td className="py-1.5 pr-3">
                          {item.stockName}
                          <span className="ml-1 font-mono text-xs text-muted-foreground">{item.code}</span>
                        </td>
                        <td className="py-1.5 pr-3">{item.startDate}</td>
                        <td className={cn("py-1.5 pr-3 text-right", toneClass(item.playerReturn))}>{formatPct(item.playerReturn)}</td>
                        <td className={cn("py-1.5 pr-3 text-right", toneClass(item.holdReturn))}>
                          {item.holdReturn == null ? "—" : formatPct(item.holdReturn)}
                        </td>
                        <td className={cn("py-1.5 pr-3 text-right", toneClass(excess))}>{excess == null ? "—" : formatPct(excess)}</td>
                        <td className={cn("py-1.5 pr-3 text-right", toneClass(item.benchReturn))}>
                          {item.benchReturn == null ? "—" : formatPct(item.benchReturn)}
                        </td>
                        <td className="py-1.5 pr-3 text-right">{item.tradeCount}</td>
                        <td className="py-1.5 pr-3 text-right text-muted-foreground">{localTime(item.createdAt)}</td>
                        <td className="py-1.5 pr-2 text-right">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              setCurveTarget({
                                gameId: item.gameId,
                                mode,
                                rank: item.rank,
                                total: item.total,
                              })
                            }
                          >
                            收益曲线
                          </Button>
                        </td>
                        <td className="py-1.5 text-right">
                          {playerId && <ShareGameRowButton item={item} playerId={playerId} mode={mode} />}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <ChallengeCurveDialog
            open={curveTarget != null}
            onOpenChange={(open) => {
              if (!open) setCurveTarget(null);
            }}
            target={curveTarget}
            playerId={playerId}
          />
          <GameBoardDialog
            open={boardTarget != null}
            onOpenChange={(open) => {
              if (!open) setBoardTarget(null);
            }}
            gameId={boardTarget?.gameId ?? null}
            mode={mode}
            playerId={playerId}
            stockLabel={boardTarget?.stockLabel}
          />
        </>
      )}

      <OverallBoardDialog
        open={overallOpen}
        onOpenChange={setOverallOpen}
        mode={mode}
        playerId={playerId}
        optIn={rankingOptIn}
        onEnableOptIn={() => void toggleOptIn()}
        optBusy={optBusy}
      />
    </div>
  );
}
