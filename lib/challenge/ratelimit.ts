// 简单的内存限频（固定窗口 + 登录渐进退避）。Render 免费版只有一个实例，够用；多实例时各算各的。
type Bucket = { count: number; resetAt: number };
type BackoffBucket = { failures: number; lockedUntil: number; lastAt: number };

const globalForLimit = globalThis as typeof globalThis & {
  __challengeLimits?: Map<string, Bucket>;
  __challengeBackoffs?: Map<string, BackoffBucket>;
};

export const LOGIN_BACKOFF_FREE_ATTEMPTS = 5;
export const LOGIN_BACKOFF_SECONDS = [30, 60, 120, 300] as const;
const LOGIN_BACKOFF_DECAY_MS = 30 * 60 * 1000;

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

/** 检查某 ID 当前是否处在登录退避冷却期内。 */
export function checkLoginBackoff(key: string, now = Date.now()): { ok: boolean; retryAfterSec: number } {
  const buckets = globalForLimit.__challengeBackoffs;
  if (!buckets) return { ok: true, retryAfterSec: 0 };
  const bucket = buckets.get(key);
  if (!bucket) return { ok: true, retryAfterSec: 0 };
  if (now - bucket.lastAt >= LOGIN_BACKOFF_DECAY_MS && bucket.lockedUntil <= now) {
    buckets.delete(key);
    return { ok: true, retryAfterSec: 0 };
  }
  if (bucket.lockedUntil > now) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)) };
  }
  return { ok: true, retryAfterSec: 0 };
}

/** 记录一次登录失败：第 1–4 次不锁，第 5 次起按 30s → 60s → 120s → 300s 渐进冷却。 */
export function recordLoginFailure(key: string, now = Date.now()): { failures: number; lockSec: number } {
  const buckets = (globalForLimit.__challengeBackoffs ??= new Map());
  if (buckets.size > 5000) {
    for (const [k, bucket] of buckets) {
      if (now - bucket.lastAt >= LOGIN_BACKOFF_DECAY_MS && bucket.lockedUntil <= now) buckets.delete(k);
    }
  }
  const prev = buckets.get(key);
  const expired = !prev || (now - prev.lastAt >= LOGIN_BACKOFF_DECAY_MS && prev.lockedUntil <= now);
  const failures = expired ? 1 : prev.failures + 1;
  const stepIndex = failures - LOGIN_BACKOFF_FREE_ATTEMPTS;
  const lockSec =
    stepIndex >= 0 ? LOGIN_BACKOFF_SECONDS[Math.min(stepIndex, LOGIN_BACKOFF_SECONDS.length - 1)] : 0;
  buckets.set(key, {
    failures,
    lockedUntil: lockSec > 0 ? now + lockSec * 1000 : 0,
    lastAt: now,
  });
  return { failures, lockSec };
}

/** 登录成功后立刻清空该 ID 的失败计数与冷却状态。 */
export function clearLoginFailures(key: string) {
  globalForLimit.__challengeBackoffs?.delete(key);
}

export function resetRateLimits() {
  globalForLimit.__challengeLimits = undefined;
  globalForLimit.__challengeBackoffs = undefined;
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 64) || "unknown";
  return request.headers.get("x-real-ip")?.trim().slice(0, 64) || "unknown";
}
