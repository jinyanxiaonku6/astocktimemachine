"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { fetchChallengeView, fetchReplay } from "@/lib/challenge/client";
import {
  marksFromLedger,
  pickBestGame,
  type GameSharePayload,
  type SummarySharePayload,
} from "@/lib/challenge/share";
import { renderGameShareCard, renderSummaryShareCard, shareOrDownload } from "@/lib/challenge/share-card";
import type { MyRecordView, RecordItem, ScoreMode } from "@/lib/challenge/score-types";
import type { ChallengeView } from "@/lib/challenge/game";

const KAI = '"Kaiti SC","STKaiti","KaiTi","BiauKai","Songti SC","Noto Serif SC",serif';

export function payloadFromView(
  view: ChallengeView,
  rank: number | null,
  total: number | null,
): GameSharePayload | null {
  const reveal = view.reveal;
  if (!reveal) return null;
  return {
    gameId: view.id,
    mode: view.mode === "margin" ? "margin" : "normal",
    name: reveal.name,
    code: reveal.code,
    startDate: reveal.startDate,
    endDate: reveal.endDate,
    playerReturn: reveal.playerReturn,
    holdReturn: reveal.holdReturn,
    benchReturn: reveal.benchReturn,
    rank,
    total,
    bars: view.bars.map((bar) => ({ t: bar.t, open: bar.open, high: bar.high, low: bar.low, close: bar.close })),
    marks: marksFromLedger(view.ledger),
  };
}

export function payloadFromRecord(data: MyRecordView): SummarySharePayload {
  const best = pickBestGame(data.items);
  return {
    nickname: data.nickname ?? "匿名玩家",
    mode: data.mode === "margin" ? "margin" : "normal",
    games: data.summary.games,
    beatHoldPct: data.summary.beatHoldPct,
    avgExcessVsHold: data.summary.avgExcessVsHold,
    best: best ? { gameId: best.gameId, playerReturn: best.playerReturn, stockName: best.stockName } : null,
  };
}

async function payloadFromRecordItem(item: RecordItem, playerId: string, mode: ScoreMode): Promise<GameSharePayload> {
  const stored = await fetchReplay({ id: item.gameId, playerId, mode });
  const view = await fetchChallengeView({
    id: item.gameId,
    step: 20,
    orders: stored.orders,
    token: stored.token,
    reveal: true,
    mode,
  });
  const payload = payloadFromView(view, item.rank, item.total);
  if (!payload) throw new Error("还不能分享这一局，请稍后再试。");
  return payload;
}

function ShareButton({
  label,
  size = "sm",
  disabled,
  onShare,
}: {
  label: string;
  size?: "sm" | "xs";
  disabled?: boolean;
  onShare: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const click = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await onShare();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button size={size} variant="outline" onClick={() => void click()} disabled={disabled || busy}>
        {busy ? "生成中…" : label}
      </Button>
      {message && (
        <span className="text-xs text-up" role="alert">
          {message}
        </span>
      )}
    </span>
  );
}

export function ShareGameButton({
  payload,
  size = "sm",
  disabled,
  label = "分享战报",
}: {
  payload: GameSharePayload | null;
  size?: "sm" | "xs";
  disabled?: boolean;
  label?: string;
}) {
  return (
    <ShareButton
      label={label}
      size={size}
      disabled={disabled || !payload}
      onShare={async () => {
        if (!payload) throw new Error("还不能分享这一局。");
        const blob = await renderGameShareCard(payload);
        await shareOrDownload(blob, `时光盲盒-${payload.gameId}.png`, "时光盲盒战报", `用局号 ${payload.gameId} 来挑战我`);
      }}
    />
  );
}

/** 战绩列表里点击时，用已有的复盘接口取 K 线和起止日期（该页本身没有这些字段）。 */
export function ShareGameRowButton({ item, playerId, mode = "normal" }: { item: RecordItem; playerId: string; mode?: ScoreMode }) {
  return (
    <ShareButton
      label="分享"
      size="xs"
      onShare={async () => {
        const payload = await payloadFromRecordItem(item, playerId, mode);
        const blob = await renderGameShareCard(payload);
        await shareOrDownload(blob, `时光盲盒-${payload.gameId}.png`, "时光盲盒战报", `用局号 ${payload.gameId} 来挑战我`);
      }}
    />
  );
}

export function ShareSummaryButton({ data }: { data: MyRecordView }) {
  return (
    <ShareButton
      label="分享战绩"
      size="sm"
      onShare={async () => {
        const blob = await renderSummaryShareCard(payloadFromRecord(data));
        await shareOrDownload(blob, "时光盲盒-我的战绩.png", "时光盲盒战绩");
      }}
    />
  );
}

export function ConfirmStartDialog({
  startId,
  currentId,
  onConfirm,
  onCancel,
}: {
  startId: string;
  currentId: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-4" role="dialog" aria-modal="true" aria-label="确认开局">
      <div className="w-full max-w-sm border border-foreground/70 bg-card p-5">
        <h2 className="text-2xl" style={{ fontFamily: KAI }}>
          有一局还在进行中
        </h2>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          你有一局尚未走完（局号 {currentId}）。用这个链接会从头开局 {startId}，当前进度会被覆盖。
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button size="sm" onClick={onConfirm}>
            从头开局
          </Button>
        </div>
      </div>
    </div>
  );
}
