import type { Metadata } from "next";
import { ChallengeApp } from "@/components/challenge-app";

export const metadata: Metadata = {
  title: "时光盲盒 · 股票时光机",
  description: "时光盲盒：随机抽一天一只 A 股，隐藏日期和名称，20 个交易日模拟交易，结算揭晓。",
};

export default function ChallengePage() {
  return <ChallengeApp />;
}
