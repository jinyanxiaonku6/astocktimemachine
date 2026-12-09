// 在浏览器里把战报画成竖版 PNG。只在客户端调用。
import QRCode from "qrcode";
import { formatPct } from "@/lib/format";
import {
  chartBarsForShare,
  formatShareRank,
  shareGameCaption,
  shareGameUrl,
  shareHomeUrl,
  type ShareMode,
  type GameSharePayload,
  type ShareBar,
  type ShareMark,
  type SummarySharePayload,
} from "@/lib/challenge/share";

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1440;

const C = {
  bg: "#f3efe4",
  paper: "#faf7f1",
  ink: "#1c1916",
  muted: "#6f675c",
  line: "#ddd4c4",
  grid: "#efe8dc",
  up: "#b4332a",
  down: "#1d6b45",
  liq: "#1c1916",
};

const SERIF = '"Noto Serif CJK SC","Noto Serif SC","Kaiti SC","STKaiti","KaiTi","Songti SC",serif';
const SANS = '"Noto Sans CJK SC","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif';

const QR_SIZE = 200;
const FOOTER = 280;

async function ensureFonts() {
  if (typeof document === "undefined" || !document.fonts) return;
  try {
    await document.fonts.ready;
    await Promise.allSettled([
      document.fonts.load(`72px ${SERIF}`),
      document.fonts.load(`32px ${SANS}`),
    ]);
  } catch {
    /* 用系统回退字体 */
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("二维码生成失败。"));
    img.src = src;
  });
}

async function qrImage(url: string): Promise<HTMLImageElement> {
  const dataUrl = await QRCode.toDataURL(url, {
    width: QR_SIZE * 2,
    margin: 1,
    errorCorrectionLevel: "M",
    color: { dark: C.ink, light: C.paper },
  });
  return loadImage(dataUrl);
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("无法生成图片。"))), "image/png");
  });
}

function fillRound(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, color: string) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function strokeRound(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, color: string) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();
}

function tone(value: number | null): string {
  if (value == null || value === 0) return C.ink;
  return value > 0 ? C.up : C.down;
}

function drawHeader(ctx: CanvasRenderingContext2D, kicker: string, title: string, mode: ShareMode = "normal") {
  ctx.fillStyle = C.muted;
  ctx.font = `500 22px ${SANS}`;
  ctx.letterSpacing = "6px";
  ctx.fillText("A SHARE · CHALLENGE", 72, 88);
  ctx.letterSpacing = "0px";
  ctx.fillStyle = C.ink;
  ctx.font = `700 72px ${SERIF}`;
  ctx.fillText("时光盲盒", 72, 180);
  if (mode === "margin") {
    // 两融局：标题右侧一枚深色标签
    const bx = 72 + ctx.measureText("时光盲盒").width + 28;
    fillRound(ctx, bx, 128, 108, 60, 10, C.ink);
    ctx.fillStyle = C.paper;
    ctx.font = `700 36px ${SERIF}`;
    ctx.fillText("两融", bx + 18, 171);
  }
  ctx.fillStyle = C.muted;
  ctx.font = `28px ${SANS}`;
  ctx.fillText(mode === "margin" ? `${kicker} · 两融模式` : kicker, 72, 230);
  ctx.fillStyle = C.ink;
  ctx.font = `700 44px ${SERIF}`;
  ctx.fillText(title, 72, 300);
}

function drawFooter(ctx: CanvasRenderingContext2D, url: string, qr: HTMLImageElement) {
  const y = CARD_HEIGHT - FOOTER;
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(72, y);
  ctx.lineTo(CARD_WIDTH - 72, y);
  ctx.stroke();

  const qrX = CARD_WIDTH - 72 - QR_SIZE;
  const qrY = y + 36;
  fillRound(ctx, qrX - 8, qrY - 8, QR_SIZE + 16, QR_SIZE + 16, 8, C.paper);
  ctx.drawImage(qr, qrX, qrY, QR_SIZE, QR_SIZE);

  ctx.fillStyle = C.muted;
  ctx.font = `24px ${SANS}`;
  const label = "扫码或打开网址开始挑战";
  ctx.fillText(label, 72, y + 80);
  const textWidth = qrX - 96;
  wrapText(ctx, url, 72, y + 124, textWidth, 36);
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, lineHeight: number) {
  ctx.fillStyle = C.ink;
  ctx.font = `22px ${SANS}`;
  // 优先在 ? 或 / 处折行
  if (ctx.measureText(text).width <= maxWidth) {
    ctx.fillText(text, x, y);
    return;
  }
  const cut = text.lastIndexOf("?");
  const head = cut > 0 ? text.slice(0, cut) : text;
  const tail = cut > 0 ? text.slice(cut) : "";
  if (tail && ctx.measureText(head).width <= maxWidth) {
    ctx.fillText(head, x, y);
    ctx.fillText(tail, x, y + lineHeight);
    return;
  }
  let line = "";
  let row = 0;
  for (const ch of text) {
    const next = line + ch;
    if (ctx.measureText(next).width > maxWidth && line) {
      ctx.fillText(line, x, y + row * lineHeight);
      line = ch;
      row += 1;
    } else line = next;
  }
  if (line) ctx.fillText(line, x, y + row * lineHeight);
}

function drawKline(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  bars: ShareBar[],
  marks: ShareMark[],
) {
  fillRound(ctx, x, y, w, h, 8, C.paper);
  strokeRound(ctx, x, y, w, h, 8, C.line);
  if (bars.length === 0) return;
  const padL = 20;
  const padR = 72;
  const padT = 28;
  const padB = 36;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const originX = x + padL;
  const originY = y + padT;

  let lo = Math.min(...bars.map((b) => b.low));
  let hi = Math.max(...bars.map((b) => b.high));
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const span = hi - lo;
  const slot = innerW / bars.length;
  const py = (price: number) => originY + ((hi - price) / span) * innerH;
  const px = (i: number) => originX + (i + 0.5) * slot;

  ctx.strokeStyle = C.grid;
  ctx.lineWidth = 1;
  for (let g = 1; g <= 3; g += 1) {
    const gy = originY + (innerH * g) / 4;
    ctx.beginPath();
    ctx.moveTo(originX, gy);
    ctx.lineTo(originX + innerW, gy);
    ctx.stroke();
  }

  const bodyW = Math.max(3, Math.min(10, slot * 0.62));
  bars.forEach((bar, i) => {
    const color = bar.close >= bar.open ? C.up : C.down;
    const cx = px(i);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, py(bar.high));
    ctx.lineTo(cx, py(bar.low));
    ctx.stroke();
    const top = py(Math.max(bar.open, bar.close));
    const bot = py(Math.min(bar.open, bar.close));
    const bh = Math.max(2, bot - top);
    ctx.fillStyle = color;
    ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);
  });

  const byT = new Map(bars.map((bar, i) => [bar.t, i]));
  for (const mark of marks) {
    const i = byT.get(mark.t);
    if (i == null) continue;
    const bar = bars[i];
    const cx = px(i);
    ctx.beginPath();
    if (mark.side === "liq") {
      const cy = py(bar.high) - 22;
      ctx.moveTo(cx, cy - 11);
      ctx.lineTo(cx + 11, cy);
      ctx.lineTo(cx, cy + 11);
      ctx.lineTo(cx - 11, cy);
      ctx.closePath();
      ctx.fillStyle = C.liq;
    } else if (mark.side === "buy") {
      const tip = py(bar.low) + 6;
      ctx.moveTo(cx, tip);
      ctx.lineTo(cx - 8, tip + 14);
      ctx.lineTo(cx + 8, tip + 14);
      ctx.closePath();
      ctx.fillStyle = C.up;
    } else {
      const tip = py(bar.high) - 6;
      ctx.moveTo(cx, tip);
      ctx.lineTo(cx - 8, tip - 14);
      ctx.lineTo(cx + 8, tip - 14);
      ctx.closePath();
      ctx.fillStyle = C.down;
    }
    ctx.fill();
  }

  ctx.fillStyle = C.muted;
  ctx.font = `20px ${SANS}`;
  ctx.textAlign = "right";
  ctx.fillText(hi.toFixed(2), x + w - 16, originY + 8);
  ctx.fillText(lo.toFixed(2), x + w - 16, originY + innerH + 4);
  ctx.textAlign = "left";
}

function newCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  return canvas;
}

function paintBackground(ctx: CanvasRenderingContext2D) {
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  fillRound(ctx, 36, 36, CARD_WIDTH - 72, CARD_HEIGHT - 72, 16, C.paper);
}

export async function renderGameShareCard(payload: GameSharePayload): Promise<Blob> {
  await ensureFonts();
  const url = shareGameUrl(payload.gameId, payload.mode);
  const qr = await qrImage(url);
  const canvas = newCanvas();
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法生成图片。");
  paintBackground(ctx);
  drawHeader(ctx, "单局战报", `局号  ${payload.gameId}`, payload.mode);

  ctx.fillStyle = C.ink;
  ctx.font = `700 56px ${SERIF}`;
  ctx.fillText(payload.name, 72, 390);
  const nameW = ctx.measureText(payload.name).width;
  ctx.fillStyle = C.muted;
  ctx.font = `32px ${SANS}`;
  ctx.fillText(payload.code, 72 + nameW + 24, 390);
  ctx.font = `26px ${SANS}`;
  ctx.fillText(`${payload.startDate} 至 ${payload.endDate}`, 72, 440);

  const stats = [
    { label: "你的收益", value: payload.playerReturn, strong: true },
    { label: "买入持有", value: payload.holdReturn, strong: false },
    { label: "沪深300全收益", value: payload.benchReturn, strong: false },
  ];
  stats.forEach((stat, i) => {
    const sx = 72 + i * 320;
    ctx.fillStyle = C.muted;
    ctx.font = `22px ${SANS}`;
    ctx.fillText(stat.label, sx, 510);
    ctx.fillStyle = tone(stat.value);
    ctx.font = stat.strong ? `700 54px ${SANS}` : `700 40px ${SANS}`;
    ctx.fillText(stat.value == null ? "—" : formatPct(stat.value), sx, 572);
  });

  if (payload.rank != null && payload.total != null) {
    ctx.fillStyle = C.ink;
    ctx.font = `700 40px ${SERIF}`;
    ctx.fillText(`本局号排名  ${formatShareRank(payload.rank, payload.total)}`, 72, 650);
  }

  const bars = chartBarsForShare(payload.bars);
  drawKline(ctx, 72, 690, CARD_WIDTH - 144, 380, bars, payload.marks);

  ctx.fillStyle = C.ink;
  ctx.font = `700 36px ${SERIF}`;
  ctx.fillText(shareGameCaption(payload.gameId), 72, 1128);

  drawFooter(ctx, url, qr);
  return toBlob(canvas);
}

export async function renderSummaryShareCard(payload: SummarySharePayload): Promise<Blob> {
  await ensureFonts();
  const url = shareHomeUrl(payload.mode);
  const qr = await qrImage(url);
  const canvas = newCanvas();
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法生成图片。");
  paintBackground(ctx);
  drawHeader(ctx, "我的战绩", payload.nickname || "匿名玩家", payload.mode);

  ctx.fillStyle = C.muted;
  ctx.font = `24px ${SANS}`;
  ctx.fillText("跑赢买入持有的局数占比", 72, 420);
  ctx.fillStyle = C.ink;
  ctx.font = `700 120px ${SERIF}`;
  const hero = payload.beatHoldPct == null ? "—" : `${Math.round(payload.beatHoldPct * 100)}%`;
  ctx.fillText(hero, 72, 560);

  const rows = [
    { label: "对局数", text: String(payload.games), color: C.ink },
    {
      label: "平均超额收益",
      text: payload.avgExcessVsHold == null ? "—" : formatPct(payload.avgExcessVsHold),
      color: tone(payload.avgExcessVsHold),
    },
  ];
  rows.forEach((row, i) => {
    const ry = 660 + i * 150;
    ctx.fillStyle = C.muted;
    ctx.font = `24px ${SANS}`;
    ctx.fillText(row.label, 72, ry);
    ctx.fillStyle = row.color;
    ctx.font = `700 56px ${SANS}`;
    ctx.fillText(row.text, 72, ry + 70);
  });

  ctx.fillStyle = C.muted;
  ctx.font = `24px ${SANS}`;
  ctx.fillText("最好的一局", 72, 960);
  if (payload.best) {
    ctx.fillStyle = C.ink;
    ctx.font = `700 44px ${SERIF}`;
    const label = payload.best.stockName ? `${payload.best.gameId}  ${payload.best.stockName}` : payload.best.gameId;
    ctx.fillText(label, 72, 1024);
    ctx.fillStyle = tone(payload.best.playerReturn);
    ctx.font = `700 48px ${SANS}`;
    ctx.fillText(formatPct(payload.best.playerReturn), 72, 1088);
  } else {
    ctx.fillStyle = C.muted;
    ctx.font = `32px ${SANS}`;
    ctx.fillText("还没有对局", 72, 1024);
  }

  drawFooter(ctx, url, qr);
  return toBlob(canvas);
}

export type ShareImage = { blob: Blob; filename: string; title: string };

/** 下载分享图。电脑端和手机端预览里的「下载图片」都走这里。 */
export function downloadShareImage(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(href), 2000);
}

export type CopyImageResult = "copied" | "unsupported" | "failed";

type ClipboardItemCtor = {
  new (items: Record<string, Blob | Promise<Blob>>): ClipboardItem;
  supports?: (type: string) => boolean;
};

/** 浏览器是否具备把 PNG 写入剪贴板的接口。最终能否写入，以 copyShareImageToClipboard 的结果为准。 */
export function imageClipboardSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (window.isSecureContext === false) return false;
  const ctor = (window as Window & { ClipboardItem?: ClipboardItemCtor }).ClipboardItem;
  if (!ctor || !navigator.clipboard || typeof navigator.clipboard.write !== "function") return false;
  if (typeof ctor.supports === "function") {
    try {
      return ctor.supports("image/png");
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 把 PNG 写入剪贴板。必须在用户点击「复制图片」的处理函数里同步调用：
 * navigator.clipboard.write 在本函数第一个 await 之前就发出，图片用 Promise 形式交给 ClipboardItem，
 * 这样 Safari 等要求「写入发生在用户手势中」的浏览器也能接受。
 */
export function copyShareImageToClipboard(blob: Blob): Promise<CopyImageResult> {
  if (!imageClipboardSupported()) return Promise.resolve("unsupported");
  const ctor = (window as Window & { ClipboardItem?: ClipboardItemCtor }).ClipboardItem as ClipboardItemCtor;
  const png = blob.type === "image/png" ? blob : blob.slice(0, blob.size, "image/png");
  let item: ClipboardItem;
  try {
    item = new ctor({ "image/png": Promise.resolve(png) });
  } catch {
    return Promise.resolve("unsupported");
  }
  let writing: Promise<void>;
  try {
    writing = navigator.clipboard.write([item]);
  } catch {
    return Promise.resolve("failed");
  }
  return writing.then(
    () => "copied" as const,
    () => "failed" as const,
  );
}
