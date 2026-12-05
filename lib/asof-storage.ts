export const ASOF_STORAGE_KEY = "hqtm:asOf";
export const DEFAULT_ASOF = "2007-10-16";

const ASOF_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isAsOfDate(value: string | null | undefined): value is string {
  return typeof value === "string" && ASOF_PATTERN.test(value);
}

/** 从 localStorage 读到的观察日；格式不对就当作没有。 */
export function parseStoredAsOf(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return isAsOfDate(value) ? value : null;
}

export function resolveInitialAsOf(input: {
  urlDate?: string | null;
  storedDate?: string | null;
  lastTradeDate?: string | null;
  defaultDate?: string;
}): string {
  const fallback = isAsOfDate(input.defaultDate) ? input.defaultDate : DEFAULT_ASOF;
  const fromUrl = isAsOfDate(input.urlDate) ? input.urlDate : null;
  const fromStore = isAsOfDate(input.storedDate) ? input.storedDate : null;
  let date = fromUrl ?? fromStore ?? fallback;
  if (isAsOfDate(input.lastTradeDate) && date < input.lastTradeDate) {
    date = input.lastTradeDate;
  }
  return date;
}

export function readStoredAsOf(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return parseStoredAsOf(window.localStorage.getItem(ASOF_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function writeStoredAsOf(date: string): void {
  if (typeof window === "undefined" || !isAsOfDate(date)) return;
  try {
    window.localStorage.setItem(ASOF_STORAGE_KEY, date);
  } catch {
    // 隐私模式或额度满了就跳过，不影响当次浏览。
  }
}
