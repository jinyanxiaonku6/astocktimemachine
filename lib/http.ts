import { MarketError } from "./db";

// A past date never changes, so let the browser keep it and save database reads.
export function cacheHeaders(asOf: string | null): HeadersInit {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  return asOf && asOf < today
    ? { "Cache-Control": "public, max-age=3600" }
    : { "Cache-Control": "no-store" };
}

/** 单行脱敏：去掉换行，并抹去可能出现在异常文本里的令牌、cookie、哈希和连接凭证。 */
export function sanitizeLogMessage(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED_JWT]")
    .replace(/\bscrypt\$[^\s"'`,;]+/gi, "[REDACTED_HASH]")
    .replace(/((?:authToken|token|cookie|password|secret)\s*[=:]\s*)[^\s"'`,;]+/gi, "$1[REDACTED]")
    .replace(/(libsql|https?):\/\/[^/\s@]+@/gi, "$1://[REDACTED]@")
    .trim()
    .slice(0, 300);
}

/** 5xx 服务端异常统一打一行 JSON，便于 Render 日志检索且不泄露敏感字段。 */
export function logServerError(
  error: unknown,
  context: { scope?: string; status?: number; code?: string } = {},
) {
  const name = error instanceof Error ? error.name : typeof error;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const entry = {
    level: "error",
    ts: new Date().toISOString(),
    scope: context.scope ?? "api",
    status: context.status ?? 500,
    code: context.code ?? "SERVER",
    name,
    message: sanitizeLogMessage(rawMessage),
  };
  console.error(JSON.stringify(entry));
}

export function errorResponse(error: unknown) {
  if (error instanceof MarketError) {
    if (error.status >= 500) {
      logServerError(error, { scope: "market", status: error.status, code: error.code });
    }
    return Response.json({ error: error.code, message: error.message }, { status: error.status });
  }
  logServerError(error, { scope: "market", status: 500, code: "SERVER" });
  return Response.json({ error: "SERVER", message: "读取行情库失败。" }, { status: 500 });
}
