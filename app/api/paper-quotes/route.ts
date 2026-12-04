import { cacheHeaders, errorResponse } from "@/lib/http";
import { getPaperQuotes } from "@/lib/market";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const codes = (params.get("codes") ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
  const asOf = params.get("asOf");
  try {
    return Response.json(await getPaperQuotes(asOf, codes), {
      headers: cacheHeaders(asOf),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
