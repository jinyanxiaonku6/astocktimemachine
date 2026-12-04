import { MarketError } from "./db";

// A past date never changes, so let the browser keep it and save database reads.
export function cacheHeaders(asOf: string | null): HeadersInit {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  return asOf && asOf < today
    ? { "Cache-Control": "public, max-age=3600" }
    : { "Cache-Control": "no-store" };
}

export function errorResponse(error: unknown) {
  if (error instanceof MarketError) {
    return Response.json({ error: error.code, message: error.message }, { status: error.status });
  }
  console.error(error);
  return Response.json({ error: "SERVER", message: "读取行情库失败。" }, { status: 500 });
}
