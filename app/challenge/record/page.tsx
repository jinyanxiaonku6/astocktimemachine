import type { Metadata } from "next";
import { ChallengeRecord } from "@/components/challenge-record";

export const metadata: Metadata = {
  title: "我的战绩 · 时光盲盒",
  description: "时光盲盒战绩：跑赢买入持有的局数占比、平均超额收益和每一局的复盘。",
};

export default function ChallengeRecordPage() {
  return <ChallengeRecord />;
}
