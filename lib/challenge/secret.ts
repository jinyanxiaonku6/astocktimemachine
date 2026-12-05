// 签名密钥：进度凭证和登录会话共用同一个来源，用不同的前缀隔离。
// CHALLENGE_SECRET；没设就由写令牌/只读令牌派生（只用于签名，不会泄露令牌）；本地都没有时用固定开发密钥。
import { createHash } from "node:crypto";

export function secret(): string {
  const explicit = process.env.CHALLENGE_SECRET?.trim();
  if (explicit) return explicit;
  const derived = process.env.TURSO_WRITE_AUTH_TOKEN?.trim() || process.env.TURSO_AUTH_TOKEN?.trim();
  if (derived) return createHash("sha256").update(`hqtm-challenge-secret:${derived}`).digest("hex");
  return "hqtm-local-dev-secret";
}
