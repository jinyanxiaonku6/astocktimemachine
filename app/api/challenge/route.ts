import { errorResponse } from "@/lib/http";
import { normalizeGameId } from "@/lib/challenge/id";
import { getGame } from "@/lib/challenge/data";
import { ChallengeError, parseOrders } from "@/lib/challenge/game";
import { parseMode, playByMode } from "@/lib/challenge/margin";
import { issueProgress, verifyProgress } from "@/lib/challenge/progress";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { id, step, orders: [{ step, side, lots }], token?, reveal?: boolean, mode?: "normal" | "margin" }
// 只回到 step 天为止的 K 线和账户；reveal 只在 step = 20 时给出日期、代码和简称。
// 往后走一天必须带上一次回包里的 token（见 lib/challenge/progress.ts），回包带新的 token。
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
    const mode = parseMode(body.mode);
    const step = Number(body.step ?? 0);
    const orders = parseOrders(body.orders ?? []);
    verifyProgress(id, step, orders, body.token, mode);
    const game = await getGame(id);
    const view = playByMode(mode, game, step, orders, body.reveal === true);
    view.token = issueProgress(id, step, orders.slice(0, view.accepted), mode);
    return Response.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ChallengeError) {
      return Response.json({ error: "CHALLENGE", message: error.message }, { status: error.status });
    }
    return errorResponse(error);
  }
}
