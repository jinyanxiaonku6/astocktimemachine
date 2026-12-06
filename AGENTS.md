# 行情时光机 — 本地 Agent 工作说明

给从零接手的本地 agent 用。仓库：https://github.com/jinyanxiaonku6/astocktimemachine  
线上：https://astocktimemachine.onrender.com  
本文不含任何密钥。令牌只放本机环境变量或本机密钥文件，不进 git、不写进日志、不出现在对话里。

以 GitHub 上最新的 `main` 为准。先 `git fetch` / `git pull` 再开工，不要把本文或其它交接稿里出现过的哈希当成现状。

## 产品

- 主页：选定一个观察日，看截至当天的 A 股行情和大事。价格、K 线、大事都停在观察日，不用这天之后的资料。价格不复权。
- 模拟买卖在主页。手机上「自选时间」和「确定」只放在「卖出」那一行下面，K 线下方不要再放一套。页头的日期、确定、前一/后一交易日/最近不要改。
- 主页文案是：「回到这一天的A股。方向键可换交易日。」不要恢复已删的统计行（库内股票数、大事条数、行情收到日等）。
- 「时光盲盒」是挑战模式。资金固定 100 万，ST 用已有行情推断，不另存字段。已有局号必须可复现，不要改抽题规则导致旧局对不上。
- 唯一 ID 登录已上线，不要擅自改设计：全站唯一、大小写不敏感、可改名；12 位登录码分三组显示，只存哈希；已登录设备可扫码登录新设备（5 分钟有效、一次性）；管理员核实本人后可重置登录码，旧码和会话失效；已有名字先到先得，本地 playerId 在注册时绑定；合并时较早的那次提交胜出；不用邮箱、手机或第三方登录。
- K 线已有 MA5 / MA10 / MA20 和 MACD。MA 是收盘价简单均线。MACD 用 A 股习惯：DIF = EMA12 − EMA26，DEA = EMA9(DIF)，柱 = 2×(DIF−DEA)。为避免图左端空值，接口对可见 K 线额外返回 `warmupCloses`（约 80 个收盘价、不带日期），只参与计算、不画出来，也不能泄漏观察日之后的数据。盲盒侧 `EXTRA_BARS` 现为 80。
- 分享图目前故意不画 MA10 / MACD，改之前先问一声。
- 先不要做 PE（需要按公告日对齐的盈利数据，库里还没有）。KDJ 在待办，未接到要求不要做。

## 技术栈与目录

- Next.js 15、React 19、Node.js 22+、TypeScript、lightweight-charts v4、Tailwind 4。行情和成绩都走 `@libsql/client`。
- 应用代码在 `app/`、`components/`、`lib/`。时光盲盒在 `lib/challenge/`、`components/challenge-app.tsx`。主页在 `components/market-app.tsx`、`components/paper-trading-panel.tsx`。
- 成绩库迁移在 `migrations/`（001、002、003）。管理脚本：`scripts/migrate-scores.mjs`、`scripts/reset-login-code.mjs`。行情导入与建库在 `scripts/import_market.py`、`scripts/build_online_db.py`。
- 测试：`npm test`（`package.json` 里列出的 `tests/*.test.ts`）。改指标、盲盒进度、登录或成绩时必须跑通。

## 本地运行

```bash
npm install
npm run dev    # http://127.0.0.1:43123
npm test
npm run build && npm start
```

未配置 `TURSO_DATABASE_URL` 时，行情库默认读 `data/online.sqlite`，也可用 `MARKET_DB` 指向本地文件。未配置成绩远程库时，成绩库默认写 `data/scores.sqlite`，也可用 `SCORES_DB`。

`data/online.sqlite` 大约 3.6 GB，不在 git 里。没有这份库就无法在本地完整体验主页。测试用的是 `data/online-sample.sqlite`（约 202MB），由 `npm test` 指定，但这份文件同样被 `.gitignore` 排除、不在仓库里。全新 clone 后，这两份库都需要单独拷到本机 `data/` 目录。不要把 sqlite、`.env`、令牌提交进仓库（见 `.gitignore`）。

Windows 上建议把项目放在用户目录下的固定文件夹，例如 `C:\Users\<用户名>\projects\<项目名>\`，中间数据放该目录下的 `data`，不要放桌面、下载或用户主目录根下。

## 两套数据库（务必分开）

### 行情库 `hangqing-time-machine`

- 应用只读。环境变量：`TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN`（只读令牌）。
- 约 3.6 GB / Starter 5.0 GB。表包括 `stock_daily`、`stock`、`trading_day`、`event`、`index_daily`、`industry_daily`、`day_stats`、`meta` 等。价格不复权（`meta.price_adjust = 'none'`）。没有 PE / EPS / 净利润字段。
- 不要对行情库做写操作，不要为均线或 MACD 另存序列（用已有收盘价在服务端或客户端算）。

### 成绩库 `hqtm-scores`

- 主机：`libsql://hqtm-scores-jinyanxiaonku6.aws-ap-southeast-1.turso.io`（以 Turso 控制台为准）。
- 环境变量：`SCORES_DATABASE_URL`（推荐显式指定成绩库 URL）+ `TURSO_WRITE_AUTH_TOKEN`。
- 线上已开删除保护。现行写令牌是表级权限（v2）：对 `challenge_score` 有读/写/删，对 `player_account`、`player_login_link` 没有 DELETE。不要用能删账号表的全库令牌当长期线上令牌。
- 表：`challenge_score`（含 `mode`，默认 `normal`，`UNIQUE(game_id, player_id, mode)`）、`player_account`、`player_login_link`。
- **绝对不要**执行 `turso db tokens invalidate`：会作废该库所有令牌，线上会立刻挂。临时需要更高权限时，用 `turso db tokens create hqtm-scores -e 1d` 造一天有效的令牌，用完删文件。
- 会话和进度签名用 `CHALLENGE_SECRET`。线上已经配置。不要随便轮换，否则进行中的进度凭证和登录会话会失效。没设时代码会从写令牌或只读令牌派生，只用于签名，不能把令牌写进日志或回包。

其它相关变量（一般不用改）：`NEXT_PUBLIC_SITE_ORIGIN`（分享链接域名）；管理脚本用 `SCORES_ADMIN_URL` / `SCORES_ADMIN_TOKEN`、迁移用 `SCORES_MIGRATE_URL` / `SCORES_MIGRATE_TOKEN`，只在执行对应脚本时于本机临时提供。

## 部署（Render）

- Web Service 名 `astocktimemachine`，ID `srv-dca374jrjlhs738lnhv0`，新加坡，免费实例，Node 22。Blueprint 见 `render.yaml`。健康检查：`GET /api/health`（不读数据库）。
- `render.yaml` 里 `autoDeploy: true`，但实际经常不自动部署。推到 `main` 后必须在 Render 控制台或 API 里确认是否出现新部署；没有就手动 `trigger_deploy`。
- 用 API 改环境变量会自动触发一次部署，这时不要再手动 `trigger_deploy`，以免打出两次。
- 只改代码、不改环境变量时：测试通过 → 提交 → `git push origin <完整commit哈希>:main`（不要 force push）→ 确认部署 → 核对线上。
- 上线后至少核对：`GET /` 为 200 且文案仍正确；`GET /challenge` 为 200；K 线接口在指定 `asOf` 与 `range` 下返回的可见根数正确，并带约 80 个 `warmupCloses`；应用日志里没有 5xx。该服务没有请求级访问日志，排错看应用日志和主动探测。
- 闲置后第一次打开可能要等约一分钟唤醒，这是免费实例的正常现象，不要当成故障。

## 与云端协作

GitHub `main` 是唯一准绳。本地 agent 和云端 bot 都可能改这个仓库，按下面做，避免错位：

- 额度恢复后，云端 bot 不会自动开工，等用户叫再动。
- 动手前一律先拉最新的 `origin/main`，不要用本文或其它交接稿里的哈希当现状。
- 本地若有还没推的改动，先推到 `main`，或先跟云端说一声，避免两边同时改同一处。
- 只快进推送：`git push origin <完整commit哈希>:main`，不要 force push。若不是快进（说明两边已分叉），停下来问用户，不要强推覆盖。
- 部署只跟已经推上 `main` 的哈希走。

## 改代码时的约束

- 先说清方案，等用户确认再改仓库、再部署。不要擅自创建、删除、公开发布或强推。用户明确说「没问题就上线」之类时，按上面的部署流程做完并回报核对结果。
- 不要改已有局号的抽题可复现性。不要改唯一 ID 登录的既定规则。不要把密钥、数据库文件或 Google Drive 上的种子库当成可以随便下载、分享、删除的文件。
- 不要登录用户的 GitHub、Google / Gmail 或其它账号，除非用户在这轮对话里明确要求，并且令牌由用户在本机提供。
- 提交信息用中文、写清做了什么。推送用完整哈希：`git push origin <hash>:main`。

## 已知未修问题（未要求不要主动改）

- 扫码登录倒计时可能短暂显示成 5:01，只是展示问题。
- 退出登录不会作废已经偷走的会话 cookie。
- 过期的 `player_login_link` 行会累积（现行令牌不能删这张表）。
- 同一 ID 登录频率限制可能造成约 10 分钟锁住。
- 上市初期、历史根数不够的股票，图左端均线或 MACD 可能仍为空。
- 分享图没有 MA10 / MACD。
- Render 没有请求级 5xx 日志。

## 额度（2026-12 月初核对过，会变）

Turso Starter：行情库约占用 3.6 GB / 5.0 GB。行读取、行写入当时远未用满，月度额度约在每月 1 日重置。加均线或 MACD 不必扩容；若要做 PE，需要单独的按公告日对齐的盈利表，那是新数据，不是现有收盘价能算出来的。
