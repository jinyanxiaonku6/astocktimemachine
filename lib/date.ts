import { MarketError } from "./db";

export function shanghaiToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function parseAsOf(input: string | null): string {
  if (!input || !/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    throw new MarketError(400, "BAD_DATE", "日期要用 YYYY-MM-DD。");
  }
  const [year, month, day] = input.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new MarketError(400, "BAD_DATE", "没有这一天。");
  }
  if (input < "2005-01-01") {
    throw new MarketError(400, "BEFORE_COVERAGE", "这版从 2005 年 1 月 1 日看起。");
  }
  if (input > shanghaiToday()) {
    throw new MarketError(400, "FUTURE", "不能观察未来。");
  }
  return input;
}
