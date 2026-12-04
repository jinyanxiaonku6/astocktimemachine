import { cacheHeaders, errorResponse } from "@/lib/http";
import { getStocks } from "@/lib/market";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const search = new URL(request.url).searchParams;
  const asOf = search.get("asOf");
  try {
    const page = await getStocks({
      asOf,
      sort: search.get("sort"),
      industry: search.get("industry"),
      q: search.get("q"),
      offset: search.get("offset"),
      limit: search.get("limit"),
    });
    return Response.json(page, { headers: cacheHeaders(asOf) });
  } catch (error) {
    return errorResponse(error);
  }
}
