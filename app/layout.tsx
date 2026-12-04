import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "行情时光机",
  description: "选定一个日期，查看截至那天的 A 股行情和大事。",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">{children}</body>
    </html>
  );
}
