# 股票时光机 — 本地 Agent 工作说明

给从零接手的本地 agent 用。仓库：https://github.com/jinyanxiaonku6/astocktimemachine  
线上：https://astocktimemachine.onrender.com  
本文不含任何密钥。令牌只放本机环境变量或本机密钥文件，不进 git、不写进日志、不出现在对话里。

以 GitHub 上最新的 `main` 为准。先 `git fetch` / `git pull` 再开工，不要把本文或其它交接稿里出现过的哈希当成现状。

必须由用户本人完成的操作（Turso 给权限、Render API key、GitHub 凭据、croc 接收等），见用户电脑上的交接文件 `C:\Users\Rookie\projects\grokbothandoff\local-agent-handoff\human.md`。按里面的步骤告诉用户怎么做，不要代为登录，也不要让用户把令牌贴进对话。

## 产品

- 主页：选定一个观察日，看截至当天的 A 股行情和大事。价格、K 线、大事都停在观察日，不用这天之后的资料。价格不复权。除权除息日会跳空。模拟账户在除权日按 `corporate_action` 自动处理送转、派现（扣股息税）和默认配股，跳过的日期也会补上。
- 主页可以看总市值和历史市盈率 `PE(TTM)`，并支持按总市值降序、按市盈率升序排序（亏损股标「亏损」，不排在市盈率升序前列）。总市值 = 当天不复权收盘价 × 当天总股本（唯一 CDR 标的 `689009` 九号公司已按 10 倍 CDR 折算比例修正到位）；`PE(TTM)` = 当天总市值 ÷ 观察日已公开的最新滚动 4 季度归母净利润（严格按 `stock_earnings.announce_date <= 观察日` 过滤，不泄露未来财报）。缺数据时显示“—”。
- 历史简称 `stock_name` 已覆盖 **3,076 只**股票的带官方生效日期时间线（深市全覆盖 3,066 只 + 沪市 10 只核心蓝筹），共 10,417 条 `is_pit=1` 区间记录；其余沪市/北交所个股暂用现行简称兜底。大事记 `event` 已收录 **545 条**（覆盖至 2026 年政策与市场关键节点）。
- 模拟买卖在主页。手机上「自选时间」和「确定」只放在「卖出」那一行下面，K 线下方不要再放一套。页头的日期、确定、前一/后一交易日/最近不要改。
- 主页文案是：「如果可以回到过去。你会如何选择。」不要恢复已删的统计行（库内股票数、大事条数、行情收到日等）。
- 复盘页 `/review`：画官方指数、申万一级、申万二级、申万三级和个股的日 K。两种视图是分栏和同图。同图画原始点位，不把起点归一到 100（用户 2026-12-09 说「这个算了」）。面板顶部自动展示区间涨跌幅、最高/最低价、最大回撤；个股面板自动在除权日标「权」字提示，并支持仅在复盘页生效的「不复权 / 前复权」切换（不影响主页和数据库不复权口径）。标注包括箭头文字框、事件竖虚线（严格按时间保序、多层错落避让，支持鼠标拖拽微调）、极值和阶段色条；支持撤销（`Ctrl+Z`）、一键清空标注、常用时间段快捷按钮、标准/宽屏 PPT 比例 PNG 导出，以及导出/导入 JSON。标注本地存 `localStorage`，登录唯一 ID 后自动云同步到成绩库（`/api/review/state`，优先写 `review_state` 表，若表级写令牌无权限则自动回退至 `player_login_link` 的 `review-state:<playerId>` 行，清理过期链接时会跳过该前缀）。
- 复盘页的截止日期读取行情库里实际存在的最新交易日。以后增量更新行情后，复盘页会跟着走，不用再改代码，也不要把截止日期写死。
- 「时光盲盒」是挑战模式。资金固定 100 万，ST 用已有行情推断，不另存字段。已有局号必须可复现，不要改抽题规则导致旧局对不上。题库截止日 `POOL_END` 在 `lib/challenge/game.ts`，固定为 `2026-12-04`。行情库往后更新时，不要把 `POOL_END` 改成最新日期。
- 唯一 ID 登录已上线，不要擅自改设计：全站唯一、大小写不敏感、可改名；12 位登录码分三组显示，只存哈希；已登录设备可扫码登录新设备（5 分钟有效、一次性）；管理员核实本人后可重置登录码，旧码和会话失效；已有名字先到先得，本地 playerId 在注册时绑定；合并时较早的那次提交胜出；不用邮箱、手机或第三方登录。
- 成绩上的名字和登录账号是两回事。用户说某个名字的登录码找不到时，先查 `player_account` 有没有这个 `name_key`，再查 `challenge_score` 里同名昵称落在哪个 `player_id`，以及这个 `player_id` 是否已经绑定账号。有账号才重置。只有昵称、没有账号时，先说明情况，等用户决定是否新建账号并绑到原来的 `player_id`。绑定沿用注册时的做法：账号主键就是这个 `player_id`，成绩留在原处，不要搬迁或改写成绩行。
- `scripts/reset-login-code.mjs <ID>` 只会生成随机登录码，替换哈希，并把 `session_epoch` 加 1，已登录会话和未使用的新设备链接随之失效。脚本不接受自定义码。登录码固定 12 位，字符只能是 `23456789ABCDEFGHJKMNPQRSTUVWXYZ`，不能用 `0`、`O`、`1`、`I`、`L`。用户指定了符合规则的自定义码时，按同一套加盐 scrypt 写入哈希，并同样让旧会话失效。新登录码只交给用户本人，不写进仓库、日志或长期文件。
- K 线已有 MA5 / MA10 / MA20、MACD 和 KDJ(9,3,3)（副图支持 `MACD | KDJ` 切换）。MA 是收盘价简单均线；MACD 用 A 股习惯：DIF = EMA12 − EMA26，DEA = EMA9(DIF)，柱 = 2×(DIF−DEA)；KDJ 用标准 9 日 RSV 与 1/3 平滑。为避免图左端空值，接口对可见 K 线额外返回 `warmupCloses` 与 `warmupHlc`（约 80 根、不带日期），只参与计算、不画出来，也不能泄漏观察日之后的数据。盲盒侧 `EXTRA_BARS` 现为 80。
- 分享图生成后会弹出站内预览，可以「复制图片」或「下载图片」。分享图目前故意不画 MA10 / MACD / KDJ，改之前先问一声。
- 页面：`/` 主页，`/review` 复盘，`/challenge` 时光盲盒，`/challenge/record` 我的战绩，`/challenge/login` 登录。

## 技术栈与目录

- Next.js 15、React 19、Node.js 22+、TypeScript、lightweight-charts v4、Tailwind 4。行情和成绩都走 `@libsql/client`。
- 应用代码在 `app/`、`components/`、`lib/`。时光盲盒在 `lib/challenge/`、`components/challenge-app.tsx`。主页在 `components/market-app.tsx`、`components/paper-trading-panel.tsx`。复盘在 `components/review-app.tsx`、`components/review-chart.tsx`、`lib/review.ts`，接口在 `app/api/review/`。
- 成绩库迁移在 `migrations/`（001、002、003、005）。管理脚本：`scripts/migrate-scores.mjs`、`scripts/reset-login-code.mjs`、`scripts/cleanup-expired-links.mjs`、`scripts/turso_batch_exec.mjs`。行情导入与增量更新在 `scripts/import_market.py`、`scripts/build_online_db.py`、`scripts/incremental_update.py`。数据源辅助在 `scripts/sources.py`。除权除息在 `scripts/import_corporate_actions.py`。股本和总市值在 `scripts/fetch_share_capital.py`、`scripts/build_market_cap.py`。历史简称在 `scripts/import_name_history.py`。财报盈利与 PE(TTM) 在 `scripts/fetch_earnings.py`。大事记同步在 `scripts/upload_events_turso.py`。
- 测试：`npm test`（`package.json` 里列出的 `tests/*.test.ts`，含复盘和分享预览）。改指标、盲盒进度、登录、成绩或复盘时必须跑通。

## 本地运行

```bash
npm install
npm run dev    # http://127.0.0.1:43123
npm test
npm run build && npm start
```

未配置 `TURSO_DATABASE_URL` 时，行情库默认读 `data/online.sqlite`，也可用 `MARKET_DB` 指向本地文件。未配置成绩远程库时，成绩库默认写 `data/scores.sqlite`，也可用 `SCORES_DB`。

`data/online.sqlite` 大约 3.6 GB，未纳入 git。没有这份库就无法在本地完整体验主页和复盘。测试用的是 `data/online-sample.sqlite`（约 202MB），由 `npm test` 指定，但这份文件同样被 `.gitignore` 排除、未放入仓库。全新 clone 后，这两份库都需要单独拷到本机 `data/` 目录。不要把 sqlite、`.env`、令牌提交进仓库（见 `.gitignore`）。

Windows 上建议把项目放在用户目录下的固定文件夹，例如 `C:\Users\<用户名>\projects\<项目名>\`，中间数据放该目录下的 `data`，不要放桌面、下载或用户主目录根下。

## 两套数据库（务必分开）

### 行情库 `hangqing-time-machine`

- 网站运行时只读。环境变量：`TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN`（只读令牌）。
- 2026-12-27 增量更新后，行情和除权除息已补至最新收盘日（`2026-12-25`），并新增 `stock_earnings` 表（271,222 条严格按披露日对齐的 TTM 归母净利润，覆盖全市场 5,897 只股票，体积仅 17.1 MB）。
- 表包括 `stock_daily`、`stock`、`stock_name`、`stock_earnings`、`trading_day`、`event`、`index_daily`、`index_info`、`industry_daily`、`industry_info`、`sw_sub_industry_info`、`sw_sub_industry_daily`、`day_stats`、`corporate_action`、`meta` 等。价格不复权（`meta.price_adjust = 'none'`）。`stock_daily.total_mv` 是总市值，单位元。`stock_earnings` 为 `WITHOUT ROWID` 主键 `(code, announce_date, report_date)` 聚簇表。
- 网站不要对行情库做写操作，不要为均线或 MACD 另存序列（用已有收盘价在服务端或客户端算）。用户明确要求更新行情时，按下面的「行情增量更新指南」只追加新数据。不要删库，不要整库覆盖，不要用 `turso db import` 重建线上库。

### 成绩库 `hqtm-scores`

- 主机：`libsql://hqtm-scores-jinyanxiaonku6.aws-ap-southeast-1.turso.io`（以 Turso 控制台为准）。
- 环境变量：`SCORES_DATABASE_URL`（推荐显式指定成绩库 URL）+ `TURSO_WRITE_AUTH_TOKEN`。
- 线上已开删除保护。现行写令牌是表级权限（v2）：对 `challenge_score` 有读/写/删，对 `player_account`、`player_login_link` 没有 DELETE。不要用能删账号表的全库令牌当长期线上令牌。
- 表：`challenge_score`（含 `mode`，默认 `normal`，`UNIQUE(game_id, player_id, mode)`）、`player_account`、`player_login_link`、`review_state`（复盘云同步表；在无独立写权限时自动兼容回退至 `player_login_link`）。
- **绝对不要**执行 `turso db tokens invalidate`：会作废该库所有令牌，线上会立刻挂。临时需要更高权限时，用 `turso db tokens create hqtm-scores -e 1d` 造一天有效的令牌，用完删文件。
- 会话和进度签名用 `CHALLENGE_SECRET`。线上已经配置。不要随便轮换，否则进行中的进度凭证和登录会话会失效。没设时代码会从写令牌或只读令牌派生，只用于签名，不能把令牌写进日志或回包。

其它相关变量（一般不用改）：`NEXT_PUBLIC_SITE_ORIGIN`（分享链接域名）；管理脚本用 `SCORES_ADMIN_URL` / `SCORES_ADMIN_TOKEN`、迁移用 `SCORES_MIGRATE_URL` / `SCORES_MIGRATE_TOKEN`，只在执行对应脚本时于本机临时提供。

## 行情增量更新指南

只在用户要求更新行情时做。现已沉淀为可复用脚本 `scripts/incremental_update.py`（支持 `--dry-run`、`--local <path>`、`--turso`，自动检测落后区间、按新浪/申万/中证/东财接口拉取并核对后通过 `INSERT OR IGNORE` 追加，不改 `POOL_END`）。手动核对要点如下：

1. 先看额度。Starter 关闭了超额计费，超限后查询会失败，状态为 BLOCKED，不会额外扣费。下载和核对会占用行读取。存储是最紧的一项。
2. 分别查看本地 `data/online.sqlite` 和 Turso 上各表的最新日期和行数。两边可能不一致。2026-12-12 更新前，本地申万二级、三级已经到 2026-12-09，Turso 仍停在 2026-12-04。要补的范围以落后的一侧为准，截止到最近一个已经收盘的交易日。
3. 改本地库之前先备份 `data/online.sqlite`。备份放在项目的 `data` 目录或单独的更新目录，不要提交进 git。
4. 新行情先拉到临时库，核对后再写入 `data/online.sqlite`。
   - 个股：`ak.stock_zh_a_hist_sina`，`adjust=""`，保持不复权。
   - 宽基指数：`ak.index_zh_daily_sina`。
   - 沪深300全收益 `csiH00300`：中证指数官网的指数表现接口。
   - 申万一级、二级、三级：`ak.index_hist_sw`。
5. 这段时间若有新上市股票，补进 `stock` 和 `stock_name`，并补上股本，否则新股没有总市值。2026-12-12 补过 2026-12-08 上市的 301661 猎奇智能。
6. 写入本地库时只追加缺失日期，用 `INSERT OR IGNORE`。
   - `trading_day` 补上新交易日。
   - `stock_daily` 的 `prev_close`、`pct` 用该股上一交易日收盘价计算。`total_mv` 用当天不复权收盘价，乘以该日及之前最近一次总股本，再四舍五入。
   - 新交易日的 `day_stats` 按当天上市家数、成交家数和涨跌平家数重算。
   - 更新 `meta` 的 `price_max`、`as_of_download`、`stock_bar_count`、`stock_count`、`incremental_updated_at`。
7. 除权除息要和行情一起补。用 `scripts/import_corporate_actions.py` 里的分红、配股拉取函数，按除权日取新记录，写入 `corporate_action`。2026-12-12 第一次补行情时，东方财富限流，除权除息没有补上，后来才补了 12 月 7 日到 11 日的 46 条，全部是现金分红。这段区间如果确实有除权除息，`corporate_action` 里却没有对应的新记录，这次更新还没有完成。区间内本来就没有除权除息时，最新除权日可以早于 `price_max`。
8. 本地核对：各表最新日期一致；每个新交易日的个股行数和前一交易日接近；抽查贵州茅台、上证综指、沪深300全收益的收盘价；有新股时再抽查新股。
9. 本地核对通过后，只把新日期的行追加到 Turso。用 `INSERT OR IGNORE`，`day_stats` 和 `meta` 可以按主键更新。不要 DELETE，不要 DROP，不要整库导入。新股的 `stock`、`stock_name` 一并上传。上传行情库需要该库的写入令牌。网站自己用的 `TURSO_AUTH_TOKEN` 是只读的，不能拿来上传。令牌由用户按 `human.md` 放到本机，不要写进对话、日志或 git。
10. 上传后再对 Turso 核对一遍：`stock_daily`、`index_daily`、`industry_daily`、`sw_sub_industry_daily`、`trading_day`、`day_stats` 的最新日期，以及 `corporate_action` 的最新除权日和行数，都要和本地一致。
11. 不要改 `POOL_END`。复盘页会读取新的最新交易日，不用改代码。主页按观察日读取行情，更新数据本身不需要重新部署。只有改了代码才走部署流程。
12. 向用户回报：补了哪些交易日、各表新增行数、除权除息补了多少条、更新后的额度。

## 部署（Render）

- Web Service 名 `astocktimemachine`，ID `srv-dca374jrjlhs738lnhv0`，新加坡，免费实例，Node 22。Blueprint 见 `render.yaml`。健康检查：`GET /api/health`（不读数据库）。
- `render.yaml` 里 `autoDeploy: true`，但实际经常不自动部署。推到 `main` 后必须在 Render 控制台或 API 里确认是否出现新部署；没有就手动 `trigger_deploy`。
- 用 API 改环境变量会自动触发一次部署，这时不要再手动 `trigger_deploy`，以免打出两次。
- 只改代码、不改环境变量时：测试通过 → 提交 → `git push origin <完整commit哈希>:main`（不要 force push）→ 确认部署 → 核对线上。
- 上线后至少核对：`GET /` 为 200 且文案仍正确；`GET /challenge` 为 200；`GET /review` 为 200，且截止日期等于行情库最新交易日；K 线接口在指定 `asOf` 与 `range` 下返回的可见根数正确，并带约 80 个 `warmupCloses`；应用日志里没有 5xx。该服务没有请求级访问日志，排错看应用日志和主动探测。
- 闲置后第一次打开可能要等约一分钟唤醒，这是免费实例的正常现象，不要当成故障。

## 与云端协作

GitHub `main` 是唯一准绳。本地 agent 和云端 bot 都可能改这个仓库，按下面做，避免错位：

- 额度恢复后，云端 bot 不会自动开工，等用户叫再动。
- 动手前一律先拉最新的 `origin/main`，不要用本文或其它交接稿里的哈希当现状。
- 本地若有还没推的改动，先推到 `main`，或先跟云端说一声，避免两边同时改同一处。
- 只快进推送：`git push origin <完整commit哈希>:main`，不要 force push。若无法快进（说明两边已分叉），停下来问用户，不要强推覆盖。
- 部署只跟已经推上 `main` 的哈希走。
- GitHub 推送凭据失效时，不要在助手这边登录用户的 GitHub。按 `human.md` 告诉用户在他自己的电脑上完成推送。

## 改代码时的约束

- 新的代码改动先说清方案。用户已经同意之后，直接改仓库、测试、推送和部署，做完回报核对结果，中途不要再停下来反复确认。不要擅自创建、删除、公开发布或强推。用户明确说「没问题就上线」之类时，按上面的部署流程做完并回报核对结果。
- 不要改已有局号的抽题可复现性，也不要在更新行情时改动 `POOL_END`。不要改唯一 ID 登录的既定规则。不要把密钥、数据库文件或 Google Drive 上的种子库当成可以随便下载、分享、删除的文件。
- 不要登录用户的 GitHub、Google / Gmail 或其它账号，除非用户在这轮对话里明确要求，并且令牌由用户在本机提供。
- 提交信息用中文、写清做了什么。推送用完整哈希：`git push origin <hash>:main`。

## 已知边界与待评估事项（未要求不要主动改）

- **已修复（2026-12-13）**：扫码登录倒计时 `5:01` 展示问题、退出全部设备（递增 `session_epoch` 作废旧会话 cookie）、登录频率限制改为按 ID 渐进退避（成功即清零）、应用层单行脱敏 JSON 结构化 5xx 日志、过期 `player_login_link` 清理脚本（`scripts/cleanup-expired-links.mjs`，跳过 `ranking-opt:` 与 `review-state:`）、复盘标注账号云同步、KDJ(9,3,3)、历史 `PE(TTM)`、`689009` CDR 10 倍市值修正。
- **仍保留的自然/刻意边界**：
  - 上市初期、历史根数不够的股票，图左端均线 / MACD / KDJ 可能仍为空。
  - 分享图目前刻意不画 MA10 / MACD / KDJ（用户确认暂不改）。
  - Render 平台层无请求级访问日志（已由应用层结构化 5xx 日志补足）。
  - 其余沪市/北交所个股历史简称与个股历史行业分类（PIT 行业）受公开接口限制，后续接入 iFinD 等商业源后可补齐。

## 额度（2026-12-12 核对，会变）

Turso Starter，超额计费关闭。存储 3.8 GB / 5.0 GB，行读取 1.486 亿 / 5 亿，行写入 390 万 / 1000 万，数据库 2 / 100。月度额度在 2027 年 1 月 1 日 08:00（北京时间）重置。行读取按扫描行数计，从库里导出或下载也算在内。加均线或 MACD 不必扩容。若要做 PE，需要单独的按公告日对齐的盈利表，那是新数据，现有收盘价算不出来。
