import { createClient } from "@libsql/client";
import Database from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dbPath = path.join(root, "data", "online.sqlite");
const token = fs.readFileSync("/home/box/.secrets/hangqing-turso-db-token-write", "utf8").trim();
const url = "libsql://hangqing-time-machine-jinyanxiaonku6.aws-ap-southeast-1.turso.io";
const client = createClient({ url, authToken: token });

// Prefer better-sqlite3 if available; else use sql.js via child sqlite3 CLI export.
import { execFileSync } from "node:child_process";

function q(sql) {
  const out = execFileSync("sqlite3", ["-json", dbPath, sql], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
  return out.trim() ? JSON.parse(out) : [];
}

async function batchWithRetry(stmts, label) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await client.batch(stmts, "write");
      return;
    } catch (err) {
      const wait = Math.min(30, 2 ** attempt);
      console.log(`  ${label} retry ${attempt + 1}: ${err.message}; sleep ${wait}s`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
  }
  throw new Error(`failed ${label}`);
}

await client.execute(`
CREATE TABLE IF NOT EXISTS corporate_action (
  action_key TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  ex_date TEXT NOT NULL,
  record_date TEXT,
  pay_date TEXT,
  cash_per_10 REAL NOT NULL DEFAULT 0,
  bonus_per_10 REAL NOT NULL DEFAULT 0,
  transfer_per_10 REAL NOT NULL DEFAULT 0,
  rights_per_10 REAL NOT NULL DEFAULT 0,
  rights_price REAL,
  plan_progress TEXT,
  source TEXT NOT NULL,
  source_note TEXT
)`);
await client.execute("CREATE INDEX IF NOT EXISTS idx_ca_code_ex ON corporate_action(code, ex_date)");
await client.execute("CREATE INDEX IF NOT EXISTS idx_ca_ex ON corporate_action(ex_date)");
await client.execute({
  sql: `INSERT INTO index_info(code, name, launch_date, sort_order) VALUES (?, ?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET name=excluded.name, launch_date=excluded.launch_date, sort_order=excluded.sort_order`,
  args: ["csiH00300", "沪深300全收益", "2005-04-08", 100],
});

const bars = q("SELECT trade_date, open, high, low, close, volume, amount FROM index_daily WHERE code='csiH00300' ORDER BY trade_date");
console.log("uploading H00300", bars.length);
for (let i = 0; i < bars.length; i += 200) {
  const chunk = bars.slice(i, i + 200);
  const stmts = chunk.map((b) => ({
    sql: `INSERT INTO index_daily(code, trade_date, open, high, low, close, volume, amount) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(code, trade_date) DO UPDATE SET open=excluded.open, high=excluded.high, low=excluded.low,
          close=excluded.close, volume=excluded.volume, amount=excluded.amount`,
    args: ["csiH00300", b.trade_date, b.open, b.high, b.low, b.close, b.volume, b.amount],
  }));
  await batchWithRetry(stmts, `H00300@${i}`);
  if ((i / 200) % 5 === 0) console.log(`  H00300 ${Math.min(i + 200, bars.length)}/${bars.length}`);
}
console.log("H00300 done");

const rows = q(`SELECT action_key, code, ex_date, record_date, pay_date, cash_per_10, bonus_per_10, transfer_per_10,
  rights_per_10, rights_price, plan_progress, source, source_note FROM corporate_action`);
console.log("uploading corporate_action", rows.length);
for (let i = 0; i < rows.length; i += 100) {
  const chunk = rows.slice(i, i + 100);
  const stmts = chunk.map((r) => ({
    sql: `INSERT INTO corporate_action(action_key, code, ex_date, record_date, pay_date, cash_per_10, bonus_per_10,
            transfer_per_10, rights_per_10, rights_price, plan_progress, source, source_note)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(action_key) DO UPDATE SET record_date=excluded.record_date, pay_date=excluded.pay_date,
            plan_progress=excluded.plan_progress, source=excluded.source, source_note=excluded.source_note,
            cash_per_10=excluded.cash_per_10, bonus_per_10=excluded.bonus_per_10, transfer_per_10=excluded.transfer_per_10,
            rights_per_10=excluded.rights_per_10, rights_price=excluded.rights_price`,
    args: [r.action_key, r.code, r.ex_date, r.record_date, r.pay_date, r.cash_per_10, r.bonus_per_10,
      r.transfer_per_10, r.rights_per_10, r.rights_price, r.plan_progress, r.source, r.source_note],
  }));
  await batchWithRetry(stmts, `CA@${i}`);
  if ((i / 100) % 25 === 0) console.log(`  CA ${Math.min(i + 100, rows.length)}/${rows.length}`);
}

const ca = await client.execute("SELECT COUNT(*) AS c FROM corporate_action");
const h = await client.execute("SELECT COUNT(*) AS c FROM index_daily WHERE code='csiH00300'");
console.log("remote corporate_action=", ca.rows[0].c, "csiH00300=", h.rows[0].c);
client.close();
