import { cacheHeaders, errorResponse } from "@/lib/http";
import { getReviewCatalog } from "@/lib/review";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const catalog = await getReviewCatalog();
    return Response.json(catalog, { headers: cacheHeaders(catalog.priceMax) });
  } catch (error) {
    return errorResponse(error);
  }
}
