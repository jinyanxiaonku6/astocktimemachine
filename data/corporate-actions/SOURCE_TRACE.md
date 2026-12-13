# 分红送配与沪深300全收益数据说明

生成时间（上海）：2026-12-05T02:14:30

## 范围
- 除权除息日：2005-01-01 .. 2026-12-04
- 表：`corporate_action`（金额/比例均为**每10股**）
- 基准：`index_info`/`index_daily` 代码 `csiH00300`（中证 H00300 沪深300全收益）

## 来源
- 分红送配：东财 `ak.stock_fhps_em`（按报告期季度）+ 配股 `ak.stock_pg_em`
- 抽查对照：东财 `stock_fhps_detail_em`、巨潮 `stock_dividend_cninfo`
- H00300：中证指数官网 `csindex-home/perf/index-perf?indexCode=H00300`

## 行数（本地 online.sqlite / Turso 一致）
- corporate_action：52153（现金 50660，送转 9331，配股 178）
- csiH00300：5264

## 股息税（模拟账户）
- 持股期限：买入日 → 除权日前一日（近似股权登记日终了），自然月/年，FIFO
- <2005-06-13：20%
- 2005-06-13..2012-12-31：财税〔2005〕102号，10%
- 2013-01-01..2015-09-07：财税〔2012〕85号，≤1月20% / 1月–1年10% / >1年5%
- ≥2015-09-08：财税〔2015〕101号，≤1月20% / 1月–1年10% / >1年免征

## 抽查摘要
- 600519 茅台: db=24 em_detail=24 cninfo=28
- 000001 平安银行: db=19 em_detail=19 cninfo=20
- 000858 五粮液: db=22 em_detail=22 cninfo=22
- 601318 中国平安: db=39 em_detail=39 cninfo=40
- 300750 宁德时代: db=10 em_detail=10 cninfo=13
- 688981 中芯国际: db=0 em_detail=0 cninfo=0
- 920000 北交所: db=15 em_detail=15 cninfo=10
- 000049 德赛电池-配股: db=19 em_detail=18 cninfo=18

## 缺口
- Only plans with 方案进度 containing 实施/完成 are kept from fhps_em.
- 配股 ex_date uses 缴款起始日 (fallback 股权登记日); not every historical 配股 may list 除权日 explicitly.
- cash_per_10 / bonus_per_10 / transfer_per_10 / rights_per_10 are 每10股 units.
- Pay dates are often missing from fhps_em; cninfo spot-check fills some.
- 688981 中芯国际：东财/巨潮在 2005-01-01..2026-12-04 均无分红送配记录（公司长期未现金分红）。可用 688289 等有分红的科创板标的替代抽查。
- 300750 2026-04-22：东财与库均为每10股派 69.57，巨潮同日显示 21.78，疑似口径/拆分差异；以东财实施口径入库。
- H00300 共 5264 根，sh000300 共 5263 根，日期覆盖均为 2005-04-08..2026-12-04。
- 配股共 178 条（东财配股专题 `ak.stock_pg_em` 2005 年以来全部有登记日记录，`missing_reg_post2005 = 0`）。2026-12-13 与巨潮 `ak.stock_allotment_cninfo` 抽查对照 10 只大盘/代表标的（`601398`、`601988`、`601939`、`600036`×2、`600030`、`601166`、`601328`、`601998`、`000049`、`600015`），覆盖率、配股比例及配股价 10/10 一致；库内 `ex_date` 取缴款起始日（停牌期内），与巨潮除权基准日（复牌日）在模拟交易及盲盒回放中触发于同一复牌交易日。

完整 JSON 轨迹：`data-logs/corporate/source-trace.json`（未入库）。
