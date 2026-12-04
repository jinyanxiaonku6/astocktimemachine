// Copy stock_daily.total_mv from data/online.sqlite to Turso, one trade_date per statement.
//
// Turso starter quota: 10M rows written / month (overages disabled -> writes past the
// limit fail with BLOCKED). Each updated row = 1 row written, so this script stops
// at --max-rows and records finished dates in data-logs/market-cap/upload-state.json
// so the rest can be sent after the monthly reset.
//
// Usage (no token printed; token read from /home/box/.secrets):
//   node scripts/upload_total_mv_turso.mjs --dry-run
//   node scripts/upload_total_mv_turso.mjs --add-column --max-rows 8500000
//   node scripts/upload_total_mv_turso.mjs --max-rows 8000000            (next month)
//   node scripts/upload_total_mv_turso.mjs --create-index                 (after all dates)
// Order: newest trade_date first. Rows with NULL total_mv are not sent.
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dbPath = path.join(root, "data", "online.sqlite");
const statePath = path.join(root, "data-logs", "market-cap", "upload-state.json");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};
const dryRun = flag("--dry-run");
const maxRows = Number(opt("--max-rows", "0"));

function q(sql) {
  const out = execFileSync("sqlite3", ["-json", dbPath, sql], { maxBuffer: 512 * 1024 * 1024, encoding: "utf8" });
  return out.trim() ? JSON.parse(out) : [];
}

const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { doneDates: [], rowsSent: 0, log: [] };
const done = new Set(state.doneDates);
const perDate = q("SELECT trade_date AS d, COUNT(total_mv) AS n FROM stock_daily GROUP BY trade_date ORDER BY trade_date DESC");
const pending = perDate.filter((r) => !done.has(r.d) && r.n > 0);
const pendingRows = pending.reduce((s, r) => s + r.n, 0);
console.log(`dates pending ${pending.length}, rows pending ${pendingRows}, already sent ${state.rowsSent}`);

if (dryRun) {
  let acc = 0;
  let cut = null;
  for (const r of pending) {
    if (maxRows && acc + r.n > maxRows) break;
    acc += r.n;
    cut = r.d;
  }
  console.log(maxRows ? `with --max-rows ${maxRows}: would send ${acc} rows, dates down to ${cut}` : "no --max-rows given");
  process.exit(0);
}

const token = fs.readFileSync("/home/box/.secrets/hangqing-turso-db-token-write", "utf8").trim();
const client = createClient({ url: "libsql://hangqing-time-machine-jinyanxiaonku6.aws-ap-southeast-1.turso.io", authToken: token });

const cols = await client.execute("SELECT name FROM pragma_table_info('stock_daily') WHERE name = 'total_mv'");
if (cols.rows.length === 0) {
  if (!flag("--add-column")) throw new Error("cloud stock_daily has no total_mv; pass --add-column");
  await client.execute("ALTER TABLE stock_daily ADD COLUMN total_mv REAL");
  console.log("added column total_mv");
}

if (flag("--create-index")) {
  if (pending.length) throw new Error(`still ${pending.length} dates pending; create the index after all updates (index first would double row writes)`);
  await client.execute("CREATE INDEX IF NOT EXISTS idx_stock_daily_mv ON stock_daily(trade_date, total_mv)");
  console.log("created idx_stock_daily_mv");
  process.exit(0);
}

if (!maxRows) throw new Error("pass --max-rows N (rows written budget for this run)");
let sent = 0;
for (const { d, n } of pending) {
  if (sent + n > maxRows) break;
  const rows = q(`SELECT code, total_mv AS v FROM stock_daily WHERE trade_date='${d}' AND total_mv IS NOT NULL`);
  const payload = JSON.stringify(Object.fromEntries(rows.map((r) => [r.code, r.v])));
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await client.execute({
        sql: `UPDATE stock_daily SET total_mv = j.value
              FROM json_each(?) AS j
              WHERE stock_daily.trade_date = ? AND stock_daily.code = j.key`,
        args: [payload, d],
      });
      sent += res.rowsAffected;
      break;
    } catch (err) {
      if (/BLOCKED/i.test(String(err?.message))) throw new Error(`quota BLOCKED at ${d}; stop`);
      if (attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
    }
  }
  done.add(d);
  state.doneDates.push(d);
  state.rowsSent += n;
  if (state.doneDates.length % 50 === 0) {
    fs.writeFileSync(statePath, JSON.stringify(state));
    console.log(`${new Date().toISOString()} down to ${d}, sent this run ${sent}`);
  }
}
state.log.push({ at: new Date().toISOString(), sent, lastDate: state.doneDates.at(-1) });
fs.writeFileSync(statePath, JSON.stringify(state));
console.log(`run done: sent ${sent} rows; total sent ${state.rowsSent}`);
