# 行情时光机

选定一个日期，看截至那天的 A 股行情和大事。价格、K 线和大事都停在观察日，不用这天之后的资料。

Pick a calendar date and see A-share prices and events as of that day. Charts and the timeline stop there.

界面是中文。线上试用：[https://hangqing-time-machine.onrender.com](https://hangqing-time-machine.onrender.com)（Render 免费实例，闲置后第一次打开可能要等一分钟左右唤醒）。也可在本地运行。

## 线上版（Render + Turso）

- 在线地址：[https://hangqing-time-machine.onrender.com](https://hangqing-time-machine.onrender.com)
- 网页跑在 Render 免费 Web Service（`render.yaml`），数据库在 Turso。
- 环境变量：`TURSO_DATABASE_URL`（`libsql://…`）和 `TURSO_AUTH_TOKEN`，只在 Render 后台填写，不进 git。
- 健康检查走 `/api/health`，不读数据库。过去日期的接口响应带 `Cache-Control: public, max-age=3600`，减少 Turso 读取。

## 本地运行

需要 Node.js 22 或更新版本。

```bash
npm install
npm run dev            # 读 file:data/online.sqlite；也可设 MARKET_DB=路径 或 TURSO_DATABASE_URL
```

浏览器打开 [http://127.0.0.1:43123](http://127.0.0.1:43123)。`npm start` 绑定 `0.0.0.0:$PORT`（默认 43123）。

```bash
npm test               # 观察日是否守住（MARKET_DB 指向一份 online 库）
```

## 数据流程

1. `python scripts/import_market.py --db data/market-full.sqlite` 拉全市场（沪深北全部 A 股，含沪深交易所公布的终止上市公司；2005 年前已退市的不收）。按股票断点续传（`fetch_log` 表），中断后重跑即可接着下。
2. `npm run build:db`（= `python3 scripts/build_online_db.py --src data/market-full.sqlite --out data/online.sqlite`）生成网页用的库：
   - `stock_daily` 按 `(trade_date, code)` 聚簇（WITHOUT ROWID），每根 K 线自带 `prev_close`/`pct`（同一只股票的上一根，不会用到之后的数据）。
   - 索引 `(code, trade_date)` 给单只股票 K 线，`(trade_date, pct)`、`(trade_date, amount)` 给当日榜单，分页时只读一页那么多行。
   - `day_stats` 预先算好每个交易日的已上市/交易/涨/跌/平家数。
   - 结束时 `ANALYZE`、`VACUUM`、`integrity_check`，并切到 WAL（`turso db import` 要求）。
3. `turso db import data/online.sqlite` 上传到 Turso。

一次日期视图大约读：指数 + 行业几十行、大事记、`day_stats` 1 行、股票列表一页（50 行左右）。搜索和单只股票 K 线按需读取。

## 这版收了什么

种子库是运行 `scripts/import_market.py` 时从公开接口拉下来的，不是手写的价格。

- **指数**：上证综指、深证成指、上证50、沪深300、中证500、创业板指、中证1000、科创50。发布日之前的回补点位会删掉，所以 2007 年看不到创业板指和科创50。
- **行业**：申万宏源一级行业指数的公布序列。银行、计算机等行业开始得较晚，开始之前不显示。有的序列含编制机构对现行分类的历史回补，不等于当时终端上的旧行业指数。
- **股票**：沪深北全部 A 股。上市日来自上交所、深交所、北交所名单；退市公司和退市日来自沪深交易所的终止上市名单。观察日只显示已上市、未退市的公司。新浪没有日线的少数退市股只计入家数。
- **价格**：日线，不复权。个股大约从 2004 年 12 月起，用来算 2005 年初的涨跌。成交量单位是股，成交额单位是元。不用前复权，因为前复权会把后来的分红送转算进旧价格。
- **简称**：默认是现行简称。`data/name_history.json` 里写了有出处的更名，观察日会用当时的简称。种子里目前是深发展 A → 平安银行（2012-08-02）。
- **大事**：`data/events.json`，每条有出处。日期用公众能看到的那天。说明在 `data/EVENTS.md`。

## 自己更新行情

```bash
pip install -r scripts/requirements.txt
python scripts/import_market.py
```

默认收到上海当天。收盘后再跑，盘中可能是半根 K 线。已下过且收到截止日的股票会跳过，中断后可以接着下。

只改大事或简称：

```bash
python scripts/import_market.py --only-events
```

只拉沪深300（旧样本）：`--universe csi300`。清空重下：

```bash
python scripts/import_market.py --fresh
```

更新后运行 `npm run build:db` 生成 `data/online.sqlite`，再导入 Turso。

依赖的是 AkShare 1.20.73 当时的接口名（新浪日线、交易所上市名单、申万一级）。接口改名时以脚本里的报错为准，不要换一套未核对的价格。

## 以后接同花顺 iFinD

网页只读 libsql/SQLite（本地文件或 Turso），不关心数据从哪来。`scripts/sources.py` 里的 `MarketSource` 是分界：实现同样的方法（指数日线、个股不复权日线、上市日、行业指数），让 `import_market.py` 改用那个实现即可。表结构不用改，页面也不用改。

不要把前复权序列写进 `stock_daily`。那一列的约定是不复权成交价。

## 做不到的事

- 不是当时的行业分类（个股行业是现行申万一级）。
- 除了已经写入 `name_history.json` 的公司，简称是现在的简称。
- 大事记不是全量公告。
- 没有回测、交易和选股器。
