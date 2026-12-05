// 账号接口共用的小工具：带 cookie 的回包、必须已登录。
import {
  clearSessionCookieHeader,
  isSecureRequest,
  issueSession,
  sessionCookieHeader,
  sessionFromRequest,
  type Account,
} from "@/lib/challenge/account";
import { NO_STORE } from "@/lib/challenge/api";

export function accountJson(body: unknown, request: Request, options: { login?: Account; logout?: boolean; status?: number } = {}): Response {
  const headers = new Headers(NO_STORE);
  if (options.login) headers.append("Set-Cookie", sessionCookieHeader(issueSession(options.login), isSecureRequest(request)));
  if (options.logout) headers.append("Set-Cookie", clearSessionCookieHeader(isSecureRequest(request)));
  return Response.json(body, { status: options.status ?? 200, headers });
}

/** 没登录（或会话已作废）返回 401 响应，否则返回账号。 */
export async function requireSession(request: Request): Promise<Account | Response> {
  const account = await sessionFromRequest(request);
  if (account) return account;
  return Response.json({ error: "NOT_LOGGED_IN", message: "还没有登录，或登录已失效，请重新登录。" }, { status: 401, headers: NO_STORE });
}
