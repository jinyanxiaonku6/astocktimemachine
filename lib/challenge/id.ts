// 局号：6 位，去掉容易看混的 0/1/I/L/O。浏览器和服务器都能用，不依赖 node。
export const GAME_ID_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const GAME_ID_LENGTH = 6;

export function normalizeGameId(input: string | null | undefined): string | null {
  if (!input) return null;
  const id = input.trim().toUpperCase().replace(/[\s-]/g, "");
  if (id.length !== GAME_ID_LENGTH) return null;
  for (const ch of id) if (!GAME_ID_ALPHABET.includes(ch)) return null;
  return id;
}

export function randomGameId(random: () => number = defaultRandom): string {
  let id = "";
  for (let i = 0; i < GAME_ID_LENGTH; i += 1) {
    id += GAME_ID_ALPHABET[Math.floor(random() * GAME_ID_ALPHABET.length) % GAME_ID_ALPHABET.length];
  }
  return id;
}

function defaultRandom(): number {
  const cryptoApi = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoApi?.getRandomValues) {
    const buf = new Uint32Array(1);
    cryptoApi.getRandomValues(buf);
    return buf[0] / 2 ** 32;
  }
  return Math.random();
}
