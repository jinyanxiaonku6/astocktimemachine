"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { fetchChallengeView, fetchReplay } from "@/lib/challenge/client";
import {
  marksFromLedger,
  pickBestGame,
  type GameSharePayload,
  type SummarySharePayload,
} from "@/lib/challenge/share";
import {
  copyShareImageToClipboard,
  downloadShareImage,
  renderGameShareCard,
  renderSummaryShareCard,
  type ShareImage,
} from "@/lib/challenge/share-card";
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

type CopyState = "idle" | "copied" | "unavailable";

/**
 * 站内分享预览：图片预览、「复制图片」、「下载图片」，可关闭。
 * 电脑端和手机端统一使用，不再调用系统分享面板（电脑上系统面板里的「复制」经常不进剪贴板）。
 * 「复制图片」是图片生成之后的单独一次点击，在这次点击里直接写入剪贴板。
 */
function SharePreviewDialog({ image, onClose }: { image: ShareImage; onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<CopyState>("idle");

  useEffect(() => {
    const url = URL.createObjectURL(image.blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [image.blob]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = () => {
    // 不在写入之前 await 任何东西，保证写入发生在这次点击的用户手势里。
    void copyShareImageToClipboard(image.blob).then((result) => {
      setCopyState(result === "copied" ? "copied" : "unavailable");
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 px-3 py-4 sm:px-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${image.title}预览`}
      onClick={onClose}
    >
      <div
        className="flex max-h-[94dvh] w-full max-w-md flex-col border border-foreground/70 bg-card p-4"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-xl sm:text-2xl" style={{ fontFamily: KAI }}>
            {image.title}
          </h2>
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="关闭预览">
            关闭
          </Button>
        </div>
        <div className="mt-3 flex min-h-0 flex-1 justify-center overflow-auto bg-muted/30 p-2">
          {src && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={src} alt={`${image.title}图片预览`} className="max-h-[62dvh] w-auto max-w-full object-contain" />
          )}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={copy}>
            {copyState === "copied" ? "已复制" : "复制图片"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => downloadShareImage(image.blob, image.filename)}>
            下载图片
          </Button>
        </div>
        <p className="mt-2 text-xs leading-5 text-muted-foreground" role="status">
          {copyState === "copied"
            ? "图片已复制，可粘贴到微信等应用。"
            : copyState === "unavailable"
              ? "当前浏览器不能复制图片，请改用「下载图片」。"
              : "点「复制图片」后可粘贴到微信等应用；也可以下载图片。"}
        </p>
      </div>
    </div>
  );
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
  onShare: () => Promise<ShareImage>;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [image, setImage] = useState<ShareImage | null>(null);
  const click = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      setImage(await onShare());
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
      {image && createPortal(<SharePreviewDialog image={image} onClose={() => setImage(null)} />, document.body)}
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
        return { blob, filename: `时光盲盒-${payload.gameId}.png`, title: "时光盲盒战报" };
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
        return { blob, filename: `时光盲盒-${payload.gameId}.png`, title: "时光盲盒战报" };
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
        return { blob, filename: "时光盲盒-我的战绩.png", title: "时光盲盒战绩" };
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
