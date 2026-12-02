import { NextResponse, type NextRequest } from "next/server";

// The SSO callback must only carry the one-time `code`; anything else is dropped, and the code never leaks via Referer or caches.
export function middleware(req: NextRequest) {
  const url = req.nextUrl;
  const extra = [...url.searchParams.keys()].some((k) => k !== "code");
  if (extra) {
    const clean = new URL(url.pathname, url.origin);
    const code = url.searchParams.get("code");
    if (code) clean.searchParams.set("code", code);
    return NextResponse.redirect(clean, 303);
  }
  const res = NextResponse.next();
  res.headers.set("Referrer-Policy", "no-referrer");
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export const config = { matcher: ["/auth/sso/callback"] };
