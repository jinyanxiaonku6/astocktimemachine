import { cacheHeaders, errorResponse } from "@/lib/http";
import { getSession } from "@/lib/market";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const asOf = new URL(request.url).searchParams.get("asOf");
  try {
    return Response.json(await getSession(asOf), { headers: cacheHeaders(asOf) });
  } catch (error) {
    return errorResponse(error);
  }
}
