/**
 * 分红送配与股息税。
 *
 * 持股期限（用于差别化税率）按财税〔2012〕85号答记者问：从取得股票之日起，
 * 算至转让交割前一日；自然月/年，上月同日→本月同日为满一个月。
 * 模拟账户在除权日入账时，以「买入日 → 除权日前一日」近似股权登记日终了时的持股期限
 * （股权登记日通常为除权日上一交易日）。
 *
 * 税率按股权登记日（无则用除权日）适用的规则：
 * - 登记日 < 2005-06-13：法定 20%
 * - 2005-06-13 .. 2012-12-31：财税〔2005〕102号，实际 10%（减半征收）
 * - 2013-01-01 .. 2015-09-07：财税〔2012〕85号，≤1月20% / 1月–1年10% / >1年5%
 * - ≥2015-09-08：财税〔2015〕101号，≤1月20% / 1月–1年10% / >1年免征
 * 送转不加税。配股默认按配股价参与，现金不足则尽力认购整数股。
 */

export type CorporateAction = {
  code: string;
  exDate: string;
  recordDate: string | null;
  payDate: string | null;
  /** 每 10 股派现金额（税前，元） */
  cashPer10: number;
  /** 每 10 股送股 */
  bonusPer10: number;
  /** 每 10 股转增 */
  transferPer10: number;
  /** 每 10 股配股 */
  rightsPer10: number;
  /** 配股价（元/股） */
  rightsPrice: number | null;
  source?: string;
};

function parseYmd(value: string): { y: number; m: number; d: number } {
  const [y, m, d] = value.split("-").map(Number);
  return { y, m, d };
}

function daysInMonth(y: number, m: number): number {
  return new Date(y, m, 0).getDate();
}

/** 加自然月：同日对齐，目标月天数不足则落到月末（与 85 号举例一致）。 */
export function addCalendarMonths(ymd: string, months: number): string {
  const { y, m, d } = parseYmd(ymd);
  const idx = y * 12 + (m - 1) + months;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  const nd = Math.min(d, daysInMonth(ny, nm));
  return `${ny}-${String(nm).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

export function addCalendarYears(ymd: string, years: number): string {
  return addCalendarMonths(ymd, years * 12);
}

/**
 * 持股期限终点 holdingEnd（含）相对买入日：
 * - 未满一个月：holdingEnd < buy+1m
 * - 满一个月未满一年：buy+1m <= holdingEnd < buy+1y
 * - 满一年及以上：holdingEnd >= buy+1y
 */
export function holdingBucket(buyDate: string, holdingEnd: string): "lt1m" | "1m_1y" | "gt1y" {
  if (holdingEnd < addCalendarMonths(buyDate, 1)) return "lt1m";
  if (holdingEnd < addCalendarYears(buyDate, 1)) return "1m_1y";
  return "gt1y";
}

/** 规则日（股权登记日优先，否则除权日）上适用的股息税率。 */
export function dividendTaxRate(buyDate: string, holdingEnd: string, ruleDate: string): number {
  if (ruleDate < "2005-06-13") return 0.2;
  if (ruleDate <= "2012-12-31") return 0.1;
  const bucket = holdingBucket(buyDate, holdingEnd);
  if (ruleDate < "2015-09-08") {
    // 财税〔2012〕85号
    if (bucket === "lt1m") return 0.2;
    if (bucket === "1m_1y") return 0.1;
    return 0.05;
  }
  // 财税〔2015〕101号
  if (bucket === "lt1m") return 0.2;
  if (bucket === "1m_1y") return 0.1;
  return 0;
}

export function dayBefore(ymd: string): string {
  const { y, m, d } = parseYmd(ymd);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

export function actionHasEffect(action: CorporateAction): boolean {
  return (
    action.cashPer10 > 0 ||
    action.bonusPer10 > 0 ||
    action.transferPer10 > 0 ||
    (action.rightsPer10 > 0 && action.rightsPrice != null && action.rightsPrice > 0)
  );
}
