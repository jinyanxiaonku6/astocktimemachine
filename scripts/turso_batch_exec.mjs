#!/usr/bin/env node
// Reusable Turso market-DB helper for Python data scripts (Wave 2/3).
// Never prints tokens. Reads TURSO_DATABASE_URL / TURSO_AUTH_TOKEN from env,
// falling back to repo-root .env.turso when present.
//
// Modes:
//   node scripts/turso_batch_exec.mjs --query "SELECT MAX(trade_date) AS mx FROM stock_daily"
//   node scripts/turso_batch_exec.mjs --queries <json-file>   // { label: sql, ... }
//   node scripts/turso_batch_exec.mjs --exec <json-file> [--batch 200]
//     where <json-file> is an array of { sql, args } statements (JSON or JSONL).
import { createClient } from "@libsql/client";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

function loadEnvTurso() {
  const out = {};
  const file = path.join(root, ".env.turso");
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const args = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : dflt;
};

const envFile = loadEnvTurso();
const url = (process.env.TURSO_MARKET_URL || process.env.TURSO_DATABASE_URL || envFile.TURSO_DATABASE_URL || "").trim();
const authToken = (process.env.TURSO_MARKET_TOKEN || process.env.TURSO_AUTH_TOKEN || envFile.TURSO_AUTH_TOKEN || "").trim();
if (!url || !authToken) {
  console.error("Missing TURSO_DATABASE_URL or TURSO_AUTH_TOKEN (env or .env.turso).");
  process.exit(2);
}

const client = createClient({ url, authToken });

async function withRetry(fn, label) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (/BLOCKED/i.test(msg)) throw new Error(`Turso quota BLOCKED during ${label}; aborting.`);
      if (attempt >= 5) throw err;
      await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
    }
  }
}

try {
  const querySql = opt("--query");
  const queriesPath = opt("--queries");
  const execPath = opt("--exec");

  if (querySql) {
    const res = await withRetry(() => client.execute(querySql), "query");
    console.log(JSON.stringify(res.rows));
  } else if (queriesPath) {
    const map = JSON.parse(fs.readFileSync(queriesPath, "utf8"));
    const out = {};
    for (const [label, sql] of Object.entries(map)) {
      const res = await withRetry(() => client.execute(String(sql)), `query:${label}`);
      out[label] = res.rows;
    }
    console.log(JSON.stringify(out));
  } else if (execPath) {
    const batchSize = Math.max(1, Number(opt("--batch", "150")) || 150);
    const raw = fs.readFileSync(execPath, "utf8").trim();
    const stmts = raw.startsWith("[")
      ? JSON.parse(raw)
      : raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
    let totalRowsAffected = 0;
    let batches = 0;
    for (let i = 0; i < stmts.length; i += batchSize) {
      const chunk = stmts.slice(i, i + batchSize).map((s) => ({
        sql: s.sql,
        args: s.args ?? [],
      }));
      const results = await withRetry(() => client.batch(chunk, "write"), `batch@${i}`);
      for (const r of results) totalRowsAffected += Number(r.rowsAffected ?? 0);
      batches += 1;
    }
    console.log(JSON.stringify({ statements: stmts.length, batches, rowsAffected: totalRowsAffected }));
  } else {
    console.error("Pass --query <sql>, --queries <file>, or --exec <file>.");
    process.exit(2);
  }
} finally {
  client.close();
}
