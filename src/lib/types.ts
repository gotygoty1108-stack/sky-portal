export const ROLE_SALES = 1;
export const ROLE_ADMIN = 2;

import type { ContractData, EstimateData } from "./estimate";

export type User = {
  id: string;
  name: string;
  role: number;
  team: string;
  /** Logged in with a temporary password; must register a password before using the app. */
  mustSetPassword?: boolean;
  /** Signed in through the parent system (SSO). SSO sales only see customers they own. */
  sso?: boolean;
  /** Per-user price limits from the parent system (percent, positive numbers). */
  limits?: UserLimits;
  /** Association Owner / Admin (SSO): sees and edits every customer of the team. */
  lead?: boolean;
  /** Association Owner (SSO): approves high-risk flights. */
  approver?: boolean;
};

/** Portal admins and association members (SSO) may create 本見積・契約・業務請負記録. */
export const canDoContracts = (u: Pick<User, "role" | "sso">) => u.role === ROLE_ADMIN || !!u.sso;
/** Only the association Owner approves high-risk flights. */
export const canApprove = (u: Pick<User, "sso" | "approver">) => !!u.sso && !!u.approver;

export type UserLimits = { discountPct: number; markupPct: number; incentiveRate: number };

export type Account = { id: string; name: string; role: number; team: string; pending: boolean; updatedAt: string };

// Customer status is derived from the documents; it is never edited by hand.
export const CUSTOMER_STATUSES = ["顧客情報登録済み", "仮見積作成済み", "本見積作成済み", "契約済み", "業務請負記録済み"] as const;

export function computeStatus(c: {
  estimates: { type: string }[];
  contracts: { status: string; confirmedAt: string }[];
  records: { createdAt: string }[];
}): string {
  const confirmed = c.contracts.filter((k) => k.status === "confirmed").map((k) => k.confirmedAt).sort();
  const contracted = confirmed.length > 0;
  // Only records added after the contract count (pre-contract meeting notes don't). Timestamps are "YYYY/MM/DD HH:MM:SS".
  if (contracted && c.records.some((r) => r.createdAt >= confirmed[0])) return "業務請負記録済み";
  if (contracted) return "契約済み";
  if (c.estimates.some((e) => e.type === "本見積")) return "本見積作成済み";
  if (c.estimates.some((e) => e.type === "仮見積")) return "仮見積作成済み";
  return "顧客情報登録済み";
}
export const ESTIMATE_TYPES = ["仮見積", "本見積"] as const;

export type EstimateType = (typeof ESTIMATE_TYPES)[number];

export type EstimateDetail = {
  name: string;
  amount: number | string;
  qty: number;
  unit: string;
  subtotal: number;
};

export type Flight = {
  date: string;
  place: string;
  /** "HH:MM" */
  startTime: string;
  endTime: string;
  minutes: number;
  content: string;
};

export type CustomerRecord = {
  id: string;
  customerId: string;
  date: string;
  title: string;
  content: string;
  /** Contract the record was created from. */
  contractId: string;
  flights: Flight[];
  createdAt: string;
  updatedAt: string;
};

/** Minutes between two "HH:MM" times (crossing midnight is allowed), or null if either is missing. */
export function flightMinutes(start: string, end: string): number | null {
  const p = (t: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(t);
    return m ? +m[1] * 60 + +m[2] : null;
  };
  const s = p(start);
  const e = p(end);
  if (s === null || e === null) return null;
  return (e - s + 1440) % 1440;
}

export function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}時間${String(m).padStart(2, "0")}分` : `${m}分`;
}

export type Estimate = {
  id: string;
  customerId: string;
  date: string;
  title: string;
  amount: number;
  type: string;
  details: EstimateDetail[];
  /** Source estimate (仮見積 → 本見積). */
  sourceId: string;
  data: EstimateData;
  createdAt: string;
  updatedAt: string;
};

export type Contract = {
  id: string;
  customerId: string;
  date: string;
  title: string;
  amount: number;
  estimateId: string;
  status: ContractStatus;
  data: ContractData | null;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string;
  /** Flight plan id returned by the parent system after the confirmation webhook. */
  parentFlightPlanId: string;
};

export type ContractStatus = "draft" | "confirmed";

export type CustomerFields = {
  name: string;
  kana: string;
  contactPerson: string;
  email: string;
  phone: string;
  address: string;
  status: string;
  team: string;
  /** Account id of the person who registered the customer. */
  owner?: string;
};

export type CustomerBase = CustomerFields & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

export type Customer = CustomerBase & {
  records: CustomerRecord[];
  estimates: Estimate[];
  contracts: Contract[];
};

export type ApiResult<T> = { status: "success"; data: T } | { status: "error"; message: string };
