import { cacheHeaders, errorResponse } from "@/lib/http";
import { getReviewBars } from "@/lib/review";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  try {
    const payload = await getReviewBars({
      items: params.get("items"),
      start: params.get("start"),
      end: params.get("end"),
    });
    return Response.json(payload, { headers: cacheHeaders(payload.end) });
  } catch (error) {
    return errorResponse(error);
  }
}
