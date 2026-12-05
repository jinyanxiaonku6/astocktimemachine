import { errorResponse } from "@/lib/http";
import { normalizeGameId } from "@/lib/challenge/id";
import { getGame } from "@/lib/challenge/data";
import { ChallengeError, playGame } from "@/lib/challenge/game";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { id, step, orders: [{ step, side, lots }], reveal?: boolean }
// 只回到 step 天为止的 K 线和账户；reveal 只在 step = 20 时给出日期、代码和简称。
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "BAD_JSON", message: "请求格式不对。" }, { status: 400 });
  }
  const id = normalizeGameId(typeof body.id === "string" ? body.id : null);
  if (!id) return Response.json({ error: "BAD_ID", message: "局号是 6 位字母数字。" }, { status: 400 });
  try {
    const game = await getGame(id);
    const view = playGame(game, body.step ?? 0, body.orders ?? [], body.reveal === true);
    return Response.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ChallengeError) {
      return Response.json({ error: "CHALLENGE", message: error.message }, { status: error.status });
    }
    return errorResponse(error);
  }
}
