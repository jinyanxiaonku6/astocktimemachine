import type { Metadata } from "next";
import { ChallengeRecord } from "@/components/challenge-record";

export const metadata: Metadata = {
  title: "我的战绩 · 时光盲盒",
  description: "时光盲盒战绩：跑赢买入持有的局数占比、平均超额收益和每一局的复盘。",
};

export default async function ChallengeRecordPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string | string[] }>;
}) {
  const { mode } = await searchParams;
  // 从时光盲盒两融页点「我的战绩」会带 ?mode=margin，默认就看两融战绩；普通模式不带参数。
  return <ChallengeRecord initialMode={mode === "margin" ? "margin" : "normal"} />;
}
