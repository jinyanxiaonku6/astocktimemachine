// 昵称和玩家标识的校验。浏览器和服务器共用，不引用 node 模块。
import { NICKNAME_MAX } from "@/lib/challenge/score-types";

const NICKNAME_RE = /^[\p{Script=Han}A-Za-z0-9_\-·]+$/u;

/** 昵称：NFKC 规范化后去首尾空白，1–12 个字，只允许汉字、英文字母、数字、下划线、短横线、间隔点。 */
export function validateNickname(raw: unknown): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "请填写昵称。" };
  const value = raw.normalize("NFKC").trim();
  const length = [...value].length;
  if (length < 1) return { ok: false, reason: "请填写昵称。" };
  if (length > NICKNAME_MAX) return { ok: false, reason: `昵称最多 ${NICKNAME_MAX} 个字。` };
  if (!NICKNAME_RE.test(value)) return { ok: false, reason: "昵称只能用汉字、字母、数字、下划线、短横线和间隔点。" };
  return { ok: true, value };
}

export function validatePlayerId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return /^[A-Za-z0-9_-]{16,64}$/.test(raw) ? raw : null;
}

