import assert from "node:assert/strict";
import test from "node:test";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import jsQR from "jsqr";
import {
  SITE_ORIGIN,
  chartBarsForShare,
  decideBoot,
  formatShareRank,
  isInProgress,
  isStaleSave,
  marksFromLedger,
  parseChallengeQuery,
  pickBestGame,
  shareGameCaption,
  shareGameUrl,
  shareHomeUrl,
} from "../lib/challenge/share";

test("share URLs and caption point at the public site and the game id", () => {
  assert.equal(SITE_ORIGIN, "https://astocktimemachine.onrender.com");
  assert.equal(shareGameUrl("G9334N"), "https://astocktimemachine.onrender.com/challenge?id=G9334N");
  assert.equal(shareHomeUrl(), "https://astocktimemachine.onrender.com/challenge");
  assert.equal(shareGameCaption("G9334N"), "用局号 G9334N 来挑战我");
  assert.equal(formatShareRank(1, 1), "第 1 / 1");
  assert.equal(formatShareRank(3, 12), "第 3 / 12");
});

test("parse ?id= and ?replay=, normalize the game id", () => {
  assert.deepEqual(parseChallengeQuery("id=g9334n"), { replay: null, startId: "G9334N" });
  assert.deepEqual(parseChallengeQuery("?id=G9334N&foo=1"), { replay: null, startId: "G9334N" });
  assert.deepEqual(parseChallengeQuery("replay=K7M2QX"), { replay: "K7M2QX", startId: null });
  assert.deepEqual(parseChallengeQuery("id=BAD"), { replay: null, startId: null });
  assert.deepEqual(parseChallengeQuery(""), { replay: null, startId: null });
});

test("boot: ?id= starts a new game, but asks first when an in-progress save would be overwritten", () => {
  const mid = { id: "AAAAAA", step: 4, revealed: false, token: "t" };
  const done = { id: "AAAAAA", step: 20, revealed: true, token: "t" };
  const stale = { id: "AAAAAA", step: 5, revealed: false };
  assert.equal(isInProgress(mid), true);
  assert.equal(isInProgress(done), false);
  assert.equal(isStaleSave(stale), true);

  assert.deepEqual(decideBoot("id=G9334N", null), { action: "start", id: "G9334N" });
  assert.deepEqual(decideBoot("id=G9334N", done), { action: "start", id: "G9334N" });
  assert.deepEqual(decideBoot("?id=G9334N", mid), { action: "confirm-start", id: "G9334N", currentId: "AAAAAA" });
  assert.deepEqual(decideBoot("id=G9334N", { ...mid, id: "G9334N" }), { action: "confirm-start", id: "G9334N", currentId: "G9334N" });
  assert.deepEqual(decideBoot("id=G9334N", stale), { action: "start", id: "G9334N" }, "无效旧存档不挡开局");
  assert.deepEqual(decideBoot("replay=K7M2QX&id=G9334N", mid), { action: "replay", id: "K7M2QX" });
  assert.deepEqual(decideBoot("", mid), { action: "resume" });
  assert.deepEqual(decideBoot("", stale), { action: "clear-stale" });
  assert.deepEqual(decideBoot("", null), { action: "idle" });
});

test("best game is the highest return, ties go to the earlier one", () => {
  const items = [
    { gameId: "NEWAAA", playerReturn: 0.1, createdAt: "2026-12-06T04:00:00Z" },
    { gameId: "BESTAA", playerReturn: 0.2, createdAt: "2026-12-06T03:00:00Z" },
    { gameId: "TIEAAA", playerReturn: 0.2, createdAt: "2026-12-06T02:00:00Z" },
    { gameId: "WORSAA", playerReturn: -0.1, createdAt: "2026-12-06T01:00:00Z" },
  ];
  assert.equal(pickBestGame(items)?.gameId, "TIEAAA");
  assert.equal(pickBestGame([]), null);
});

test("share chart keeps recent history plus the hold window, and dedupes marks", () => {
  const bars = Array.from({ length: 140 }, (_, i) => ({ t: i - 119, open: 10, high: 11, low: 9, close: 10 }));
  const chart = chartBarsForShare(bars);
  assert.equal(chart[0].t, -20);
  assert.equal(chart.at(-1)?.t, 20);
  assert.equal(chart.length, 41);
  const marks = marksFromLedger([
    { t: 0, kind: "buy" },
    { t: 0, kind: "buy" },
    { t: 0, kind: "sell" },
    { t: 5, kind: "dividend" },
    { t: 8, kind: "sell" },
  ]);
  assert.deepEqual(marks, [
    { t: 0, side: "buy" },
    { t: 0, side: "sell" },
    { t: 8, side: "sell" },
  ]);
});

test("qrcode encodes the share URL and jsqr reads it back", async () => {
  const url = shareGameUrl("G9334N");
  const buf = await QRCode.toBuffer(url, { type: "png", width: 400, margin: 2, errorCorrectionLevel: "M" });
  const png = PNG.sync.read(buf);
  const decoded = jsQR(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength), png.width, png.height);
  assert.ok(decoded, "应该能解码");
  assert.equal(decoded.data, url);

  const home = shareHomeUrl();
  const homeBuf = await QRCode.toBuffer(home, { type: "png", width: 400, margin: 2, errorCorrectionLevel: "M" });
  const homePng = PNG.sync.read(homeBuf);
  const homeDecoded = jsQR(
    new Uint8ClampedArray(homePng.data.buffer, homePng.data.byteOffset, homePng.data.byteLength),
    homePng.width,
    homePng.height,
  );
  assert.ok(homeDecoded);
  assert.equal(homeDecoded.data, home);
});
