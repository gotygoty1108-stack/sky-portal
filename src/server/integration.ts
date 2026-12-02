import { createHmac, timingSafeEqual } from "crypto";
import { after } from "next/server";

// Server-to-server calls with the parent system (多摩地区学生ドローン協会 基幹システム).
// Requests carry Authorization: Bearer {SHARED_API_SECRET}; requests and responses carry
//   X-Timestamp: unix milliseconds
//   X-Signature: hex HMAC-SHA256(key = SHARED_API_SECRET, message = raw body + X-Timestamp)

const MAX_SKEW_SEC = 300;
export const DEFAULT_TEAM_ID = "team_tama_drone_assoc";

export function integrationConfig() {
  const url = (process.env.PARENT_SYSTEM_URL || "").replace(/\/+$/, "");
  const secret = process.env.SHARED_API_SECRET || "";
  return { url, secret, teamId: process.env.SKY_PORTAL_TEAM_ID || DEFAULT_TEAM_ID, enabled: Boolean(url && secret) };
}

export function sign(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(body + timestamp).digest("hex");
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Checks the bearer secret (requests only), timestamp freshness and body signature. */
export function verify(headers: Headers, body: string, secret: string, now = Date.now(), bearer = true): boolean {
  const auth = headers.get("authorization") || "";
  const ts = headers.get("x-timestamp") || "";
  const sig = (headers.get("x-signature") || "").toLowerCase();
  if (!secret || (bearer && !same(auth, `Bearer ${secret}`)) || !/^\d+$/.test(ts)) return false;
  if (Math.abs(now - Number(ts)) > MAX_SKEW_SEC * 1000) return false;
  return same(sig, sign(secret, ts, body));
}

export class IntegrationError extends Error {}

/** POSTs signed JSON to the parent system and returns the verified JSON response. */
export async function parentPost<T>(path: string, payload: unknown): Promise<T> {
  const { url, secret, enabled } = integrationConfig();
  if (!enabled) throw new IntegrationError("親システム連携が設定されていません（PARENT_SYSTEM_URL / SHARED_API_SECRET）。");
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, "X-Timestamp": ts, "X-Signature": sign(secret, ts, body) },
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new IntegrationError(`親システムがエラーを返しました（${res.status}）。`);
  if (!verify(res.headers, text, secret, Date.now(), false)) throw new IntegrationError("親システムの応答の署名を確認できませんでした。");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new IntegrationError("親システムの応答が正しくありません。");
  }
}

export type WebhookResponse = { received?: boolean; parent_flight_plan_id?: string; parent_recruitment_draft_id?: string };

/** Sends a webhook after the response; `onDone` gets the parent's reply. Failures are logged only. */
export function sendWebhook(payload: Record<string, unknown> | (() => Promise<Record<string, unknown>>), onDone?: (r: WebhookResponse) => Promise<void>) {
  if (!integrationConfig().enabled) return;
  after(async () => {
    try {
      const body = typeof payload === "function" ? await payload() : payload;
      const r = await parentPost<WebhookResponse>("/api/integrations/sky-portal/webhook", body);
      if (onDone) await onDone(r);
    } catch (e) {
      console.error("webhook failed", e);
    }
  });
}

export function auditWebhook(executor: { id: string; name: string }, action: string, targetResource: string, targetId: string, details: Record<string, unknown>) {
  sendWebhook({
    event: "audit.logged",
    team_id: integrationConfig().teamId,
    executor: { user_id: executor.id, name: executor.name },
    executor_id: executor.id,
    action,
    target_resource: targetResource,
    target_id: targetId,
    details,
    timestamp: new Date().toISOString(),
  });
}
