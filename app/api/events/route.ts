import { cacheHeaders, errorResponse } from "@/lib/http";
import { queryEvents } from "@/lib/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  try {
    const page = await queryEvents({
      asOf: params.get("asOf"),
      category: params.get("category"),
      scope: params.get("scope"),
      q: params.get("q"),
      symbol: params.get("symbol"),
      cursor: params.get("cursor"),
      limit: params.get("limit"),
    });
    return Response.json(page, { headers: cacheHeaders(page.asOf) });
  } catch (error) {
    return errorResponse(error);
  }
}
