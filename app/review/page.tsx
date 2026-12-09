import type { Metadata } from "next";
import { ReviewApp } from "@/components/review-app";

export const metadata: Metadata = {
  title: "复盘 · 股票时光机",
  description: "对照宽基、申万行业与个股日K，标记事件并导出复盘图。",
};

export default function ReviewPage() {
  return <ReviewApp />;
}
