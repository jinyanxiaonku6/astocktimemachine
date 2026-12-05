// 登录码：12 位、分三段（如 K7M2-QX9P-H4TR），字符集去掉 0 O 1 I L 这类容易看错的字符（31 个字符，约 59 位熵）。
// 只存加盐 scrypt 哈希。这个文件是纯 JS，scripts/reset-login-code.mjs 也直接引用它，保证和服务器用同一套哈希。
import { randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

export const LOGIN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const LOGIN_CODE_LENGTH = 12;
const N = 16384;
const R = 8;
const P = 1;
const KEY_LEN = 32;

/** 新登录码，展示格式 XXXX-XXXX-XXXX。 */
export function generateLoginCode() {
  let raw = "";
  for (let i = 0; i < LOGIN_CODE_LENGTH; i += 1) raw += LOGIN_CODE_ALPHABET[randomInt(LOGIN_CODE_ALPHABET.length)];
  return formatLoginCode(raw);
}

export function formatLoginCode(raw) {
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/** 用户输入 → 规范形式（大写、去掉空格和短横线）；不合格式返回 null。 */
export function normalizeLoginCode(input) {
  if (typeof input !== "string") return null;
  const raw = input.toUpperCase().replace(/[\s\-_]/g, "");
  if (raw.length !== LOGIN_CODE_LENGTH) return null;
  for (const ch of raw) if (!LOGIN_CODE_ALPHABET.includes(ch)) return null;
  return raw;
}

/** scrypt$N$r$p$盐(hex)$哈希(hex)；入参可以带短横线。 */
export async function hashLoginCode(code) {
  const raw = normalizeLoginCode(code);
  if (!raw) throw new Error("登录码格式不对");
  const salt = randomBytes(16);
  const hash = await scryptAsync(raw, salt, KEY_LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("hex")}$${Buffer.from(hash).toString("hex")}`;
}

export async function verifyLoginCode(code, stored) {
  const raw = normalizeLoginCode(code);
  const parts = typeof stored === "string" ? stored.split("$") : [];
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  const expected = Buffer.from(hashHex, "hex");
  const salt = Buffer.from(saltHex, "hex");
  // 格式不对的输入也照样算一遍哈希，避免从耗时判断输入是否合格式
  const hash = Buffer.from(await scryptAsync(raw ?? "invalid-input", salt, expected.length, { N: Number(n), r: Number(r), p: Number(p) }));
  return raw != null && hash.length === expected.length && timingSafeEqual(hash, expected);
}

/** 登录时 ID 不存在也要花同样的时间，避免从耗时枚举 ID。 */
export async function burnLoginCodeTime() {
  await scryptAsync("x", Buffer.alloc(16), KEY_LEN, { N, r: R, p: P });
}
