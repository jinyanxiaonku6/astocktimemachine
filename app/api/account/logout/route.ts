import { accountJson } from "@/lib/challenge/account-http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST：退出这台设备（清掉会话 cookie）。其他设备不受影响；要让所有设备下线，请重置登录码。
export async function POST(request: Request) {
  return accountJson({ ok: true }, request, { logout: true });
}
