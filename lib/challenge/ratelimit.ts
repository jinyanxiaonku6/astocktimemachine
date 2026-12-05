// 简单的内存限频（固定窗口）。Render 免费版只有一个实例，够用；多实例时各算各的。
type Bucket = { count: number; resetAt: number };
const globalForLimit = globalThis as typeof globalThis & { __challengeLimits?: Map<string, Bucket> };

export function rateLimit(key: string, limit: number, windowMs: number, now = Date.now()): { ok: boolean; retryAfterSec: number } {
  const buckets = (globalForLimit.__challengeLimits ??= new Map());
  if (buckets.size > 5000) {
    for (const [k, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(k);
  }
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfterSec: 0 };
  }
  if (bucket.count >= limit) return { ok: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) };
  bucket.count += 1;
  return { ok: true, retryAfterSec: 0 };
}

export function resetRateLimits() {
  globalForLimit.__challengeLimits = undefined;
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 64) || "unknown";
  return request.headers.get("x-real-ip")?.trim().slice(0, 64) || "unknown";
}
