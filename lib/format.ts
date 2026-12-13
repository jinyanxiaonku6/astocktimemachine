export function formatNumber(value: number, digits = 2): string {
  return value.toLocaleString("zh-CN", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function formatPct(value: number): string {
  const points = value * 100;
  const sign = points > 0 ? "+" : "";
  return `${sign}${points.toFixed(2)}%`;
}

export function formatAmount(yuan: number): string {
  const sign = yuan < 0 ? "-" : "";
  const value = Math.abs(yuan);
  if (value >= 1e12) return `${sign}${(value / 1e12).toFixed(2)}万亿`;
  if (value >= 1e8) return `${sign}${(value / 1e8).toFixed(2)}亿`;
  if (value >= 1e4) return `${sign}${(value / 1e4).toFixed(2)}万`;
  return `${sign}${value.toFixed(0)}`;
}

export function formatHands(shares: number): string {
  const hands = shares / 100;
  if (Math.abs(hands) >= 1e4) return `${(hands / 1e4).toFixed(2)}万手`;
  return `${Math.round(hands).toLocaleString("zh-CN")}手`;
}

export function formatPe(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "—";
  if (value < 0) return "亏损";
  if (value >= 1000) return Math.round(value).toLocaleString("zh-CN");
  return value.toFixed(1);
}

export function formatCnDate(iso: string): string {
  const [year, month, day] = iso.split("-");
  return `${year}年${Number(month)}月${Number(day)}日`;
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

export function formatWeekday(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return `星期${WEEKDAYS[date.getUTCDay()]}`;
}

export function tone(value: number | null | undefined): "up" | "down" | "flat" {
  if (value == null || Number.isNaN(value) || Math.abs(value) < 1e-12) return "flat";
  return value > 0 ? "up" : "down";
}

export function toneClass(value: number | null | undefined): string {
  const kind = tone(value);
  if (kind === "up") return "text-up";
  if (kind === "down") return "text-down";
  return "text-muted-foreground";
}

export const CATEGORY_LABEL: Record<string, string> = {
  policy: "政策",
  industry: "行业",
  company: "公司",
  market: "市场",
  all: "全部",
};
