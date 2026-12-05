import { MarketApp } from "@/components/market-app";
import { isAsOfDate } from "@/lib/asof-storage";

export const dynamic = "force-dynamic";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ date?: string }>;
}) {
  const { date } = await searchParams;
  const urlDate = isAsOfDate(date) ? date : null;
  return <MarketApp urlDate={urlDate} />;
}
