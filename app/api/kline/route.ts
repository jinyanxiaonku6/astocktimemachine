import { cacheHeaders, errorResponse } from "@/lib/http";
import { getKline } from "@/lib/market";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const asOf = url.searchParams.get("asOf");
  try {
    const data = await getKline(
      asOf,
      url.searchParams.get("kind") ?? "",
      url.searchParams.get("code") ?? "",
      url.searchParams.get("range"),
    );
    return Response.json(data, { headers: cacheHeaders(asOf) });
  } catch (error) {
    return errorResponse(error);
  }
}
