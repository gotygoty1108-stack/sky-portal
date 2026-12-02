import { NextResponse } from "next/server";
import { integrationConfig } from "@/server/integration";

export const dynamic = "force-dynamic";

/** Sends the browser to the parent system, which issues a one-time code and returns to /auth/sso/callback. */
export function GET(req: Request) {
  const { url } = integrationConfig();
  if (!url) return NextResponse.redirect(new URL("/", req.url));
  return NextResponse.redirect(`${url}/api/integrations/sky-portal/authorize`);
}
