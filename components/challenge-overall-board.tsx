"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetchOverallBoard } from "@/lib/challenge/client";
import type { OverallBoardView, OverallSort, ScoreMode } from "@/lib/challenge/score-types";
import { formatPct, toneClass } from "@/lib/format";
import { cn } from "@/lib/utils";

const SORT_LABELS: { id: OverallSort; label: string }[] = [
  { id: "avgExcessHold", label: "平均超额（对买入持有）" },
  { id: "careerCumReturn", label: "跨局累计收益" },
  { id: "avgExcessBench", label: "沪深300超额" },
];

export function OverallBoardDialog({
  open,
  onOpenChange,
  mode,
  playerId,
  optIn,
  onEnableOptIn,
  optBusy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ScoreMode;
  playerId: string | null;
  optIn: boolean;
  onEnableOptIn: () => void;
  optBusy: boolean;
}) {
  const [sort, setSort] = useState<OverallSort>("avgExcessHold");
  const [board, setBoard] = useState<OverallBoardView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !playerId || !optIn) {
      setBoard(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchOverallBoard({ playerId, mode, sort })
      .then((res) => {
        if (!cancelled) setBoard(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "总排行榜加载失败。");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, playerId, mode, sort, optIn]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] max-w-[calc(100%-1rem)] overflow-y-auto p-3 sm:w-full sm:max-w-5xl sm:p-6">
        <DialogHeader>
          <DialogTitle>{mode === "margin" ? "两融 · 总排行榜" : "普通 · 总排行榜"}</DialogTitle>
          <DialogDescription>按玩家全部对局汇总。普通和两融分开统计。只有披露战绩的玩家入榜。</DialogDescription>
        </DialogHeader>

        {!optIn ? (
          <div className="space-y-3 py-2">
            <p className="text-sm leading-6 text-muted-foreground">
              披露自己的战绩后，才能查看总排行榜，你的成绩也会进入总榜。可以随时取消披露。
            </p>
            <Button type="button" size="sm" disabled={optBusy || !playerId} onClick={onEnableOptIn}>
              {optBusy ? "保存中…" : "披露战绩并查看"}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="总榜排序">
              {SORT_LABELS.map((item) => (
                <Button
                  key={item.id}
                  type="button"
                  size="sm"
                  role="tab"
                  aria-selected={sort === item.id}
                  variant={sort === item.id ? "default" : "outline"}
                  onClick={() => setSort(item.id)}
                >
                  {item.label}
                </Button>
              ))}
            </div>

            {loading && <p className="py-4 text-sm text-muted-foreground">正在加载总排行榜……</p>}
            {error && <p className="text-sm text-up">{error}</p>}

            {board && !loading && (
              <div>
                <p className="mb-3 text-sm text-muted-foreground">
                  共 {board.total} 人
                  {board.me && (
                    <>
                      {" "}
                      · 你的名次第 {board.me.rank} 名（{board.me.displayName}）
                    </>
                  )}
                </p>
                {board.total === 0 ? (
                  <p className="text-sm text-muted-foreground">还没有人披露战绩。</p>
                ) : (
                  <div>
                    <table className="w-full table-fixed text-xs tabular-nums sm:text-sm">
                      <thead className="text-left text-xs text-muted-foreground">
                        <tr>
                          <th className="w-10 py-1 pr-1 font-normal sm:pr-3">名次</th>
                          <th className="py-1 pr-1 font-normal sm:pr-3">名字</th>
                          <th className="py-1 pr-1 text-right font-normal sm:pr-3">对局数</th>
                          <th className="py-1 pr-1 text-right font-normal sm:pr-3">平均超额</th>
                          <th className="py-1 pr-1 text-right font-normal sm:pr-3">跨局累计</th>
                          <th className="py-1 pr-1 text-right font-normal sm:pr-3">沪深300超额</th>
                          <th className="py-1 text-right font-normal">最大回撤</th>
                        </tr>
                      </thead>
                      <tbody>
                        {board.rows.map((row) => (
                          <tr
                            key={row.playerId}
                            className={cn("border-t border-border/60", row.isMe && "bg-muted font-medium")}
                          >
                            <td className="py-1.5 pr-1 sm:pr-3">{row.rank}</td>
                            <td className="break-all py-1.5 pr-1 sm:pr-3">
                              {row.displayName}
                              {row.isMe && <span className="ml-1 text-xs text-muted-foreground">（你）</span>}
                            </td>
                            <td className="py-1.5 pr-1 text-right sm:pr-3">{row.games}</td>
                            <td className={cn("py-1.5 pr-1 text-right sm:pr-3", toneClass(row.avgExcessHold))}>
                              {row.avgExcessHold == null ? "—" : formatPct(row.avgExcessHold)}
                            </td>
                            <td className={cn("py-1.5 pr-1 text-right sm:pr-3", toneClass(row.careerCumReturn))}>
                              {row.careerCumReturn == null ? "—" : formatPct(row.careerCumReturn)}
                            </td>
                            <td className={cn("py-1.5 pr-1 text-right sm:pr-3", toneClass(row.avgExcessBench))}>
                              {row.avgExcessBench == null ? "—" : formatPct(row.avgExcessBench)}
                            </td>
                            <td className={cn("py-1.5 text-right", toneClass(row.careerMaxDrawdown))}>
                              {row.careerMaxDrawdown == null ? "—" : formatPct(row.careerMaxDrawdown)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
