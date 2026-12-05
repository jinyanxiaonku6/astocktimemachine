// 进度凭证：服务器每次回包都带一个签名，证明「这局走到了第 step 天、已接受这 n 笔订单」。
// 客户端要往后走一天、或提交成绩，必须带上一个有效凭证。这样没法在第 0 天直接向接口要第 20 天的行情，
// 也没法看了后面的行情再回头改前面的订单。凭证里不含日期、代码和简称。
//
// 凭证格式：`${step}.${n}.${签名}`，签名 = HMAC-SHA256(密钥, `${局号}|${step}|${n}|${前 n 笔订单摘要}`)。
// 密钥：CHALLENGE_SECRET；没设就由写令牌/只读令牌派生（只用于签名，不会泄露令牌）；本地都没有时用固定开发密钥。

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ChallengeError, HOLD_DAYS, type ChallengeOrder } from "@/lib/challenge/game";
import type { ChallengeMode } from "@/lib/challenge/margin";

function secret(): string {
  const explicit = process.env.CHALLENGE_SECRET?.trim();
  if (explicit) return explicit;
  const derived = process.env.TURSO_WRITE_AUTH_TOKEN?.trim() || process.env.TURSO_AUTH_TOKEN?.trim();
  if (derived) return createHash("sha256").update(`hqtm-challenge-secret:${derived}`).digest("hex");
  return "hqtm-local-dev-secret";
}

export function ordersDigest(orders: ChallengeOrder[]): string {
  return createHash("sha256")
    .update(orders.map((order) => `${order.step}:${order.side}:${order.lots}`).join(","))
    .digest("hex");
}

// 普通模式的签名内容保持原样（上线前已发出去的凭证继续有效）；两融模式多带一个后缀，凭证不能在两种模式之间混用。
function sign(id: string, step: number, orders: ChallengeOrder[], mode: ChallengeMode = "normal"): string {
  return createHmac("sha256", secret())
    .update(`${id}|${step}|${orders.length}|${ordersDigest(orders)}${mode === "margin" ? "|margin" : ""}`)
    .digest("base64url")
    .slice(0, 27);
}

/** 给「已走到 step 天、已接受 orders」签发凭证。 */
export function issueProgress(id: string, step: number, accepted: ChallengeOrder[], mode: ChallengeMode = "normal"): string {
  return `${step}.${accepted.length}.${sign(id, step, accepted, mode)}`;
}

/**
 * 校验这次请求有没有提前偷看：
 * - 第 0 天且订单都在第 0 天：不需要凭证（开局看到的就是开局行情）。
 * - 其余必须带凭证，且请求的天数只能是凭证那天（可在当天追加订单），或凭证那天的下一天（订单必须原样不变）。
 */
export function verifyProgress(id: string, step: number, orders: ChallengeOrder[], token: unknown, mode: ChallengeMode = "normal"): void {
  if (step === 0 && orders.every((order) => order.step === 0)) return;
  const fail = () => new ChallengeError(403, "进度凭证无效，请重新开局或回到上次的进度。");
  if (typeof token !== "string") throw fail();
  const match = /^(\d{1,2})\.(\d{1,3})\.([A-Za-z0-9_-]{27})$/.exec(token);
  if (!match) throw fail();
  const tokenStep = Number(match[1]);
  const count = Number(match[2]);
  if (tokenStep > HOLD_DAYS || count > orders.length) throw fail();
  const expected = Buffer.from(sign(id, tokenStep, orders.slice(0, count), mode));
  const given = Buffer.from(match[3]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw fail();
  if (step === tokenStep) {
    if (!orders.slice(count).every((order) => order.step === tokenStep)) throw fail();
    return;
  }
  if (step === tokenStep + 1 && orders.length === count) return;
  throw fail();
}
