import { cacheHeaders, errorResponse } from "@/lib/http";
import { getPaperHistory } from "@/lib/market";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const codes = (params.get("codes") ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
  const to = params.get("to");
  try {
    return Response.json(await getPaperHistory(params.get("from"), to, codes), {
      headers: cacheHeaders(to),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
