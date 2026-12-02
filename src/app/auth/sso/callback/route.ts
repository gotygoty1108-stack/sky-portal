import { NextResponse } from "next/server";
import { ssoLogin, type SsoProfile } from "@/server/accounts";
import { writeLog } from "@/server/audit-log";
import { integrationConfig, IntegrationError, parentPost } from "@/server/integration";
import { getSettings, saveSettings, UserError } from "@/server/portal";
import { createSessionToken, SESSION_COOKIE, sessionCookieOptions } from "@/server/session";

export const dynamic = "force-dynamic";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

function errorPage(message: string, status = 400) {
  const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SKY-PORTAL</title>
<body style="font-family:sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;color:#334155">
<h1 style="font-size:18px">協会アカウントでログインできませんでした</h1><p>${esc(message)}</p><p><a href="/">ログイン画面へ戻る</a></p></body></html>`;
  return new NextResponse(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/** SSO callback: `?code=` is a one-time code from the parent system, exchanged server-to-server. */
export async function GET(req: Request) {
  const code = new URL(req.url).searchParams.get("code") || "";
  if (!/^[\w.~-]{8,512}$/.test(code)) return errorPage("認可コードがありません。協会システムからもう一度お試しください。");
  const { teamId } = integrationConfig();
  try {
    const p = await parentPost<SsoProfile>("/api/integrations/sky-portal/token", { grant_type: "authorization_code", code });
    if (!p?.user?.user_id || p.team?.team_id !== teamId) throw new UserError("チーム情報が一致しません。");
    if (p.role !== "admin" && p.role !== "sales") throw new UserError("権限ロールが正しくありません。");
    const teamName = String(p.team.team_name || "多摩地区学生ドローン協会").trim().slice(0, 50);
    const config = await getSettings();
    if (!config.teams.includes(teamName)) await saveSettings({ ...config, teams: [...config.teams, teamName] });
    const result = await ssoLogin(p, teamName);
    writeLog({ userId: result.user.id, userName: result.user.name, action: "ログイン（協会SSO）", result: "成功" });
    const res = NextResponse.redirect(new URL("/", req.url), 303);
    res.headers.set("Cache-Control", "no-store");
    res.cookies.set(SESSION_COOKIE, await createSessionToken(result.user, result.v), sessionCookieOptions);
    return res;
  } catch (e) {
    const message = e instanceof UserError || e instanceof IntegrationError ? e.message : "サーバーでエラーが発生しました。";
    if (!(e instanceof UserError)) console.error("sso failed", e);
    writeLog({ userId: "", action: "ログイン（協会SSO）", result: `失敗：${message}` });
    return errorPage(message, e instanceof UserError ? 403 : 502);
  }
}
