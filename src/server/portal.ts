import { backend, type Cell, type Row } from "./backend";
import {
  CUSTOMER_STATUSES,
  computeStatus,
  ESTIMATE_TYPES,
  ROLE_ADMIN,
  canApprove,
  canDoContracts,
  type Contract,
  type ContractStatus,
  type Customer,
  type CustomerBase,
  type CustomerFields,
  type CustomerRecord,
  type Estimate,
  type EstimateDetail,
  type Flight,
  type User,
} from "@/lib/types";
import { byNewest } from "@/lib/format";
import { auditWebhook } from "./integration";
import { sendConfirmedWebhook } from "./parent-webhook";
import {
  needsApproval,
  type Approval,
  adjustRange,
  currentTier,
  validAnswerPrefix,
  sortLines,
  withTierDiscount,
  SORT_GROUPS,
  type SortGroup,
  FLOW_CATEGORIES,
  maxCategory,
  parseConfig,
  sumLines,
  worstVerdict,
  type ContractData,
  type EstimateConfig,
  type EstimateData,
  type FlowAnswer,
  type Line,
  type PriceGroup,
  type Verdict,
} from "@/lib/estimate";

export class UserError extends Error {}

let queue: Promise<unknown> = Promise.resolve();
// Serializes writes inside this process so ID numbering does not collide.
/** Highest customer number ever issued, so IDs of deleted customers are never reused. */
export const LAST_CUSTOMER_NO_KEY = "lastCustomerNo";

export function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

const str = (v: Cell | undefined) => (v === undefined || v === null ? "" : String(v));
const num = (v: Cell | undefined) => {
  const n = Number(typeof v === "string" ? v.replace(/[¥,\s]/g, "") : v);
  return Number.isFinite(n) ? n : 0;
};

export function nowString(): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("year")}/${get("month")}/${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

function cleanText(v: unknown, max = 200): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function cleanDate(v: unknown): string {
  const s = cleanText(v, 40);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return `${m[1]}/${m[2]}/${m[3]}`;
  if (/^\d{4}\/\d{2}\/\d{2}/.test(s)) return s;
  return nowString().slice(0, 10);
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, "0")}`;
}

function toCustomerBase(r: Row): CustomerBase {
  return {
    id: str(r.id),
    name: str(r.name),
    kana: str(r.kana),
    contactPerson: str(r.contactPerson),
    email: str(r.email),
    phone: str(r.phone),
    address: str(r.address),
    status: str(r.status),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
    team: str(r.team),
    owner: str(r.owner),
  };
}

const isAdmin = (user: User) => user.role === ROLE_ADMIN;
// Sales accounts only see customers of their own team; admins see everything.
// Sales who signed in through the parent system only see the customers they registered.
const canAccess = (r: Row, user: User) =>
  isAdmin(user) || (str(r.team).trim() === user.team && (!user.sso || user.lead || str(r.owner) === user.id));

/** Answers needing Owner approval, labelled from the current settings (never from the request). */
function risksOf(answers: { questionId: string; optionId: string }[], config: EstimateConfig): { risks: string[]; keys: string[] } {
  const hits = answers.flatMap((a) => {
    const q = config.questions.find((x) => x.id === a.questionId);
    const o = q?.options.find((x) => x.id === a.optionId);
    return q && o && needsApproval(o) ? [{ key: `${q.id}:${o.id}`, label: `${q.title}：${o.label}` }] : [];
  });
  hits.sort((a, b) => (a.key < b.key ? -1 : 1));
  return { risks: hits.map((h) => h.label), keys: hits.map((h) => h.key) };
}

const sameList = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((x, i) => x === b[i]);
const sameRisks = (a: Approval | undefined, r: { risks: string[]; keys: string[] }) => !!a && (a.keys ? sameList(a.keys, r.keys) : sameList(a.risks, r.risks));

function nextApproval(prev: Approval | undefined, r: { risks: string[]; keys: string[] }): Approval | undefined {
  if (r.keys.length === 0) return undefined;
  return prev && sameRisks(prev, r) ? { ...prev, risks: r.risks, keys: r.keys } : { status: "locked", risks: r.risks, keys: r.keys };
}

// Association members may only build on a 仮見積 that needs no approval or has been approved by the Owner.
async function assertApproved(estimateId: string, user: User): Promise<Estimate> {
  const { Estimates } = await backend().readMany(["Estimates"]);
  const byId = (id: string) => Estimates.rows.find((r) => str(r.id) === id);
  const row = byId(estimateId);
  if (!row) throw new UserError("元になる見積が見つかりません。");
  const est = toEstimate(row);
  const prov = est.type === "仮見積" ? est : est.sourceId && byId(est.sourceId) ? toEstimate(byId(est.sourceId)!) : null;
  if (isAdmin(user)) return est;
  if (!prov || prov.type !== "仮見積") throw new UserError("協会会員の本見積・契約は、仮見積から順に作成してください。");
  const a = prov.data?.approval;
  const r = risksOf(prov.data?.answers || [], await getSettings());
  const approved = !!a && a.status === "approved" && sameRisks(a, r);
  if ((a || r.keys.length) && !approved) throw new UserError("リスクの高い飛行のため、Ownerの承認が必要です。仮見積から承認を申請してください。");
  return est;
}

/** request: association member asks the Owner; approve / reject: association Owner only. */
export async function reviewApproval(input: Record<string, unknown>, user: User): Promise<Estimate> {
  const id = cleanText(input.estimateId, 50);
  const action = cleanText(input.action, 10);
  const reason = cleanText(input.reason, 500);
  if (action !== "request" && !canApprove(user)) throw new UserError("承認は協会のOwnerのみ可能です。");
  if (action === "request" && !user.sso) throw new UserError("承認の申請は協会会員のみ可能です。");
  if (action === "reject" && !reason) throw new UserError("差し戻しの理由を入力してください。");
  const saved = await withLock(async () => {
    const { Estimates } = await backend().readMany(["Estimates"]);
    const row = Estimates.rows.find((r) => str(r.id) === id);
    if (!row) throw new UserError("対象の見積が見つかりません。");
    const est = toEstimate(row);
    await loadCustomerRow(est.customerId, user);
    const a = est.data?.approval;
    if (!a) throw new UserError("この見積は承認の必要がありません。");
    const now = nowString();
    let next: Approval;
    if (action === "request") {
      if (a.status !== "locked" && a.status !== "rejected") throw new UserError("すでに申請済みか、承認済みです。");
      next = { status: "requested", risks: a.risks, keys: a.keys, requestedBy: user.name, requestedAt: now };
    } else if (action === "approve" || action === "reject") {
      if (a.status !== "requested") throw new UserError("承認待ちの見積ではありません。");
      if (cleanText(input.requestedAt, 30) !== (a.requestedAt || "")) throw new UserError("申請内容が更新されています。画面を再読み込みして確認してください。");
      next = { ...a, status: action === "approve" ? "approved" : "rejected", reviewedBy: user.name, reviewedAt: now, reason };
    } else throw new UserError("操作が正しくありません。");
    const data = { ...est.data, approval: next };
    await backend().updateCells("Estimates", row._row, { data: JSON.stringify(data), updatedAt: now });
    return { ...est, data, updatedAt: now };
  });
  if (action !== "request") auditWebhook(user, `special_approval_${action}`, "estimate", id, { risks: saved.data.approval?.risks, reason });
  return saved;
}

function parseDetails(v: Cell | undefined): EstimateDetail[] {
  try {
    const parsed = JSON.parse(str(v) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJson<T>(v: Cell | undefined): T | null {
  try {
    const parsed = JSON.parse(str(v));
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function toEstimate(r: Row): Estimate {
  const details = parseDetails(r.details);
  const data = parseJson<EstimateData>(r.data) || {
    // Estimates saved before the workflow existed only have `details`.
    lines: details.map((d) => ({
      name: d.name,
      unitPrice: typeof d.amount === "number" ? d.amount : 0,
      qty: d.qty,
      unit: d.unit,
    })),
  };
  return {
    id: str(r.id),
    customerId: str(r.customerId),
    date: str(r.date),
    title: str(r.title),
    amount: num(r.amount),
    type: str(r.type),
    details,
    sourceId: str(r.sourceId),
    data: { ...data, lines: Array.isArray(data.lines) ? data.lines : [] },
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
  };
}

function toRecord(r: Row): CustomerRecord {
  const data = parseJson<{ flights?: Flight[] }>(r.data);
  return {
    id: str(r.id),
    customerId: str(r.customerId),
    date: str(r.date),
    title: str(r.title),
    content: str(r.content),
    contractId: str(r.contractId),
    flights: Array.isArray(data?.flights) ? data.flights : [],
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
  };
}

function toContract(r: Row): Contract {
  return {
    id: str(r.id),
    customerId: str(r.customerId),
    date: str(r.date),
    title: str(r.title),
    amount: num(r.amount),
    estimateId: str(r.estimateId),
    status: str(r.status) === "confirmed" ? "confirmed" : "draft",
    data: parseJson<ContractData>(r.data),
    createdAt: str(r.createdAt),
    updatedAt: str(r.updatedAt),
    confirmedAt: str(r.confirmedAt),
    parentFlightPlanId: str(r.parentFlightPlanId),
  };
}

// ---------- read ----------

export async function getInitialData(user: User): Promise<Customer[]> {
  const t = await backend().readMany(["Customers", "Records", "Estimates", "Contracts"]);
  const group = <T extends { customerId: string; date: string; createdAt: string }>(items: T[]) => {
    const map = new Map<string, T[]>();
    for (const it of items) {
      const list = map.get(it.customerId) || [];
      list.push(it);
      map.set(it.customerId, list);
    }
    for (const list of map.values()) list.sort(byNewest);
    return map;
  };

  const records = group<CustomerRecord>(t.Records.rows.filter((r) => str(r.id)).map(toRecord));
  const estimates = group<Estimate>(t.Estimates.rows.filter((r) => str(r.id)).map(toEstimate));
  const contracts = group<Contract>(t.Contracts.rows.filter((r) => str(r.id)).map(toContract));

  return t.Customers.rows
    .filter((r) => str(r.id) && canAccess(r, user))
    .map((r) => {
      const c = toCustomerBase(r);
      const docs = { records: records.get(c.id) || [], estimates: estimates.get(c.id) || [], contracts: contracts.get(c.id) || [] };
      return { ...c, ...docs, status: computeStatus(docs) };
    })
    .reverse();
}

// ---------- write ----------

// Keeps the status column in the sheet in sync with the documents (call inside withLock after a write).
async function refreshCustomerStatus(customerId: string) {
  const t = await backend().readMany(["Customers", "Records", "Estimates", "Contracts"]);
  const row = t.Customers.rows.find((r) => str(r.id) === customerId);
  if (!row) return;
  const of = (rows: Row[]) => rows.filter((r) => str(r.customerId) === customerId);
  const status = computeStatus({
    estimates: of(t.Estimates.rows).map((r) => ({ type: str(r.type) })),
    contracts: of(t.Contracts.rows).map((r) => ({ status: str(r.status), confirmedAt: str(r.confirmedAt) })),
    records: of(t.Records.rows).map((r) => ({ createdAt: str(r.createdAt) })),
  });
  if (str(row.status) !== status) await backend().updateCells("Customers", row._row, { status });
}

function cleanCustomerFields(input: Record<string, unknown>): CustomerFields {
  const fields: CustomerFields = {
    name: cleanText(input.name),
    kana: cleanText(input.kana),
    contactPerson: cleanText(input.contactPerson),
    email: cleanText(input.email),
    phone: cleanText(input.phone, 50),
    address: cleanText(input.address, 300),
    status: CUSTOMER_STATUSES[0],
    team: "",
  };
  if (!fields.name) throw new UserError("企業名を入力してください。");
  if (!fields.contactPerson) throw new UserError("担当者名を入力してください。");
  return fields;
}

export async function saveCustomer(input: Record<string, unknown>, user: User): Promise<{ customer: CustomerBase; isNew: boolean }> {
  const fields = cleanCustomerFields(input);
  const id = cleanText(input.id, 50);
  const requested = cleanText(input.team, 50);
  const { teams } = await getSettings();
  // Accounts with a team always register customers for that team; only admins without a team pick one.
  const chooseTeam = isAdmin(user) && !user.team;
  return withLock(async () => {
    const { Customers, Settings } = await backend().readMany(["Customers", "Settings"]);
    const existingTeam = id ? str(Customers.rows.find((r) => str(r.id) === id)?.team).trim() : "";
    if (chooseTeam && requested && requested !== existingTeam && teams.length > 0 && !teams.includes(requested)) {
      throw new UserError("チームは一覧から選んでください。");
    }
    const now = nowString();
    if (!id) {
      const maxNo = Customers.rows.reduce((max, r) => {
        const m = /^C-(\d+)$/.exec(str(r.id));
        return m ? Math.max(max, parseInt(m[1], 10)) : max;
      }, Number(Settings.rows.find((r) => str(r.key) === LAST_CUSTOMER_NO_KEY)?.value) || 0);
      const customer: CustomerBase = {
        id: `C-${String(maxNo + 1).padStart(3, "0")}`,
        ...fields,
        team: chooseTeam ? requested : user.team,
        owner: user.id,
        createdAt: now,
        updatedAt: now,
      };
      await backend().append("Customers", customer);
      return { customer, isNew: true };
    }
    const row = Customers.rows.find((r) => str(r.id) === id);
    if (!row || !canAccess(row, user)) throw new UserError("対象の顧客データが見つかりません。");
    const { status: _status, ...rest } = fields;
    void _status;
    const editable = { ...rest, team: chooseTeam ? requested : str(row.team) };
    await backend().updateCells("Customers", row._row, { ...editable, updatedAt: now });
    return { customer: { ...toCustomerBase(row), ...editable, updatedAt: now }, isNew: false };
  });
}

async function assertCustomer(customerId: string, user: User) {
  const { Customers } = await backend().readMany(["Customers"]);
  if (!Customers.rows.some((r) => str(r.id) === customerId && canAccess(r, user))) throw new UserError("対象の顧客データが見つかりません。");
}

function cleanFlights(v: unknown): Flight[] {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 200)
    .filter((f) => f && typeof f === "object")
    .map((f) => {
      const time = (t: unknown) => (/^\d{1,2}:\d{2}$/.test(cleanText(t, 5)) ? cleanText(t, 5) : "");
      const minutes = Math.round(Number(f.minutes));
      return {
        date: cleanText(f.date, 20),
        place: cleanText(f.place, 300),
        startTime: time(f.startTime),
        endTime: time(f.endTime),
        minutes: Number.isFinite(minutes) ? Math.min(1440, Math.max(0, minutes)) : 0,
        content: cleanText(f.content, 2000),
      };
    });
}

export async function saveRecord(input: Record<string, unknown>, user: User): Promise<CustomerRecord> {
  const id = cleanText(input.id, 50);
  const title = cleanText(input.title);
  const content = cleanText(input.content, 10000);
  if (!canDoContracts(user)) throw new UserError("業務記録の作成・編集は管理者または協会会員のみ可能です。");
  if (!title) throw new UserError("件名を入力してください。");
  const flights = cleanFlights(input.flights);
  const date = cleanDate(input.date);
  const now = nowString();
  return withLock(async () => {
    if (id) {
      const { Records } = await backend().readMany(["Records"]);
      const row = Records.rows.find((r) => str(r.id) === id);
      if (!row) throw new UserError("対象の記録が見つかりません。");
      const current = toRecord(row);
      await assertCustomer(current.customerId, user);
      await backend().updateCells("Records", row._row, { date, title, content, data: JSON.stringify({ flights }), updatedAt: now });
      return { ...current, date, title, content, flights, updatedAt: now };
    }
    const customerId = cleanText(input.customerId, 50);
    await assertCustomer(customerId, user);
    const record: CustomerRecord = {
      id: newId("R"),
      customerId,
      date,
      title,
      content,
      contractId: cleanText(input.contractId, 50),
      flights,
      createdAt: now,
      updatedAt: now,
    };
    await backend().append("Records", { ...record, flights: "", data: JSON.stringify({ flights }) });
    await refreshCustomerStatus(customerId);
    return record;
  });
}

// ---------- settings ----------

const CONFIG_KEY = "estimateConfig";

export async function getSettings(): Promise<EstimateConfig> {
  const { Settings } = await backend().readMany(["Settings"]);
  const row = Settings.rows.find((r) => str(r.key) === CONFIG_KEY);
  return parseConfig(row ? parseJson(row.value) : null);
}

const VERDICTS: Verdict[] = ["ok", "permit", "ng"];
const GROUPS: PriceGroup[] = ["base", "option", "flow"];
const cleanId = (v: unknown) => cleanText(v, 40).replace(/[^\w-]/g, "");
const cleanNum = (v: unknown, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
};
const list = (v: unknown, max: number): Record<string, unknown>[] =>
  Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === "object") : [];

function cleanTierPrices(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    const id = cleanId(k);
    if (id && n !== "" && n !== null && Number.isFinite(Number(n))) out[id] = Math.round(cleanNum(n, 0, 100_000_000));
  }
  return out;
}

function cleanConfig(input: Record<string, unknown>): EstimateConfig {
  const config: EstimateConfig = {
    companyName: cleanText(input.companyName, 100),
    companyInfo: cleanText(input.companyInfo, 500),
    taxRate: cleanNum(input.taxRate, 0, 0.5),
    salesAdjustPct: cleanNum(input.salesAdjustPct, 0, 100),
    salesDiscountPct: cleanNum(input.salesDiscountPct ?? input.salesAdjustPct, 0, 100),
    salesMarkupPct: cleanNum(input.salesMarkupPct ?? input.salesAdjustPct, 0, 1000),
    tiers: list(input.tiers, 20)
      .map((t) => ({ id: cleanId(t.id), label: cleanText(t.label, 50), note: cleanText(t.note, 2000) }))
      .filter((t) => t.id && t.label),
    estimateNotes: cleanText(input.estimateNotes, 2000),
    contractTerms: cleanText(input.contractTerms, 10000),
    teams: [...new Set((Array.isArray(input.teams) ? input.teams : []).slice(0, 100).map((t) => cleanText(t, 50)).filter(Boolean))],
    plans: list(input.plans, 20)
      .map((p) => ({ id: cleanId(p.id), label: cleanText(p.label, 50), description: cleanText(p.description, 200) }))
      .filter((p) => p.id && p.label),
    priceItems: list(input.priceItems, 200)
      .map((i) => ({
        id: cleanId(i.id),
        name: cleanText(i.name, 100),
        description: cleanText(i.description, 300),
        unitPrice: Math.round(cleanNum(i.unitPrice, 0, 100_000_000)),
        unit: cleanText(i.unit, 10) || "式",
        defaultQty: cleanNum(i.defaultQty, 0, 999),
        group: GROUPS.includes(i.group as PriceGroup) ? (i.group as PriceGroup) : "option",
        plan: cleanId(i.plan),
        tierPrices: cleanTierPrices(i.tierPrices),
        cost: Math.round(cleanNum(i.cost, 0, 100_000_000)),
        ...(SORT_GROUPS.includes(i.sortGroup as SortGroup) ? { sortGroup: i.sortGroup as SortGroup } : {}),
      }))
      .filter((i) => i.id && i.name),
    questions: list(input.questions, 50)
      .map((q) => ({
        id: cleanId(q.id),
        category: (Object.keys(FLOW_CATEGORIES).includes(String(q.category)) ? q.category : "other") as keyof typeof FLOW_CATEGORIES,
        title: cleanText(q.title, 200),
        help: cleanText(q.help, 500),
        branchOnly: q.branchOnly === true,
        multiple: q.multiple === true,
        showCategories: Array.isArray(q.showCategories) ? [...new Set(q.showCategories.map(cleanCategory))] : [],
        showIfAny: Array.isArray(q.showIfAny) ? q.showIfAny.slice(0, 50).map((k) => cleanText(k, 90).replace(/[^\w:-]/g, "")).filter(Boolean) : [],
        options: list(q.options, 30)
          .map((o) => ({
            id: cleanId(o.id),
            label: cleanText(o.label, 100),
            description: cleanText(o.description, 300),
            verdict: VERDICTS.includes(o.verdict as Verdict) ? (o.verdict as Verdict) : "ok",
            flightCategory: cleanCategory(o.flightCategory),
            note: cleanText(o.note, 500),
            addItems: Array.isArray(o.addItems) ? o.addItems.slice(0, 20).map(cleanId).filter(Boolean) : [],
            next: cleanId(o.next),
            tier: cleanId(o.tier),
            ...(typeof o.requiresApproval === "boolean" ? { requiresApproval: o.requiresApproval } : {}),
          }))
          .filter((o) => o.id && o.label),
      }))
      .filter((q) => q.id && q.title),
  };
  const tierIds = new Set(config.tiers.map((t) => t.id));
  for (const i of config.priceItems) {
    i.tierPrices = Object.fromEntries(Object.entries(i.tierPrices || {}).filter(([k]) => tierIds.has(k)));
  }
  for (const q of config.questions) for (const o of q.options) if (o.tier && !tierIds.has(o.tier)) o.tier = "";
  config.salesAdjustPct = Math.max(config.salesDiscountPct, Math.min(100, config.salesMarkupPct));
  if (config.questions.length === 0) throw new UserError("飛行条件の質問を1つ以上登録してください。");
  const ids = new Set(config.questions.map((q) => q.id));
  if (ids.size !== config.questions.length) throw new UserError("質問のIDが重複しています。");
  for (const q of config.questions) {
    if (q.options.length === 0) throw new UserError(`「${q.title}」に選択肢を登録してください。`);
    for (const o of q.options) {
      if (o.next && o.next !== "end" && !ids.has(o.next)) throw new UserError(`「${o.label}」の次の質問が見つかりません。`);
    }
  }
  return config;
}

export function saveSettings(input: Record<string, unknown>): Promise<EstimateConfig> {
  const config = cleanConfig(input);
  return withLock(async () => {
    const { Settings } = await backend().readMany(["Settings"]);
    const row = Settings.rows.find((r) => str(r.key) === CONFIG_KEY);
    const values = { key: CONFIG_KEY, value: JSON.stringify(config), updatedAt: nowString() };
    if (row) await backend().updateCells("Settings", row._row, values);
    else await backend().append("Settings", values);
    return config;
  });
}

// ---------- estimates / contracts ----------

function cleanLines(v: unknown): Line[] {
  return list(v, 100)
    .map((l) => ({
      ...(l.itemId ? { itemId: cleanId(l.itemId) } : {}),
      name: cleanText(l.name, 200),
      unitPrice: Math.round(cleanNum(l.unitPrice, 0, 1_000_000_000)),
      qty: cleanNum(l.qty, 0, 9999),
      unit: cleanText(l.unit, 10),
      ...(l.discount ? { discount: true } : {}),
      ...(l.discount && l.auto === "tierDiscount" ? { auto: "tierDiscount" as const } : {}),
    }))
    .filter((l) => l.name);
}

function cleanAnswers(v: unknown): FlowAnswer[] {
  return list(v, 50).map((a) => ({
    questionId: cleanId(a.questionId),
    optionId: cleanId(a.optionId),
    category: cleanText(a.category, 20),
    question: cleanText(a.question, 200),
    answer: cleanText(a.answer, 100),
    verdict: VERDICTS.includes(a.verdict as Verdict) ? (a.verdict as Verdict) : "ok",
    flightCategory: cleanCategory(a.flightCategory),
    note: cleanText(a.note, 500),
  }));
}

function cleanCategory(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(3, Math.max(0, n)) : 0;
}

/** Price range for a sales user: their own limits from the parent system, else the shared setting. */
export function salesLimits(config: EstimateConfig, user: User) {
  return user.limits ? { down: user.limits.discountPct, up: user.limits.markupPct } : { down: config.salesDiscountPct, up: config.salesMarkupPct };
}

/** Config as seen by the user: sales never get costs, and see their own price range. */
export function configFor(config: EstimateConfig, user: User): EstimateConfig {
  if (isAdmin(user)) return config;
  const { down, up } = salesLimits(config, user);
  return {
    ...config,
    salesDiscountPct: down,
    salesMarkupPct: up,
    priceItems: config.priceItems.map((i) => {
      const { cost: _cost, ...rest } = i;
      void _cost;
      return rest;
    }),
  };
}

// Discounts within this many percentage points of the sales limit are reported to the parent system.
const NEAR_LIMIT_PT = 2;

// Sales accounts may only move catalog prices within the configured range.
function applyPriceRules(lines: Line[], config: EstimateConfig, user: User, nearLimit: string[] = []): Line[] {
  const { down, up } = salesLimits(config, user);
  const catalog = new Map(config.priceItems.map((i) => [i.id, i]));
  return lines.map((l) => {
    const item = l.itemId ? catalog.get(l.itemId) : undefined;
    if (!item) {
      const { itemId: _drop, ...rest } = l;
      void _drop;
      if (!isAdmin(user) && rest.discount) throw new UserError("値引き行の追加は管理者のみ可能です。");
      return rest;
    }
    const price = item.unitPrice;
    const line = { ...l, basePrice: price };
    if (!isAdmin(user)) {
      const [min, max] = adjustRange(price, down, up);
      if (price > 0 && down > 0 && line.unitPrice < price && line.unitPrice <= Math.ceil(price * (1 - (down - NEAR_LIMIT_PT) / 100))) nearLimit.push(item.name);
      if (line.unitPrice < min || line.unitPrice > max) {
        throw new UserError(`「${item.name}」の単価は ${min.toLocaleString()}〜${max.toLocaleString()} 円の範囲で設定してください。`);
      }
      if (line.discount) throw new UserError("値引き行の追加は管理者のみ可能です。");
    }
    return line;
  });
}

async function loadCustomerRow(customerId: string, user: User) {
  const { Customers } = await backend().readMany(["Customers"]);
  const row = Customers.rows.find((r) => str(r.id) === customerId && canAccess(r, user));
  if (!row) throw new UserError("対象の顧客データが見つかりません。");
  return row;
}

const toDetails = (lines: Line[]): EstimateDetail[] =>
  lines.map((l) => ({ name: l.name, amount: l.unitPrice, qty: l.qty, unit: l.unit, subtotal: (l.discount ? -1 : 1) * Math.round(l.unitPrice * l.qty) }));

export async function saveEstimate(input: Record<string, unknown>, user: User): Promise<Estimate> {
  const id = cleanText(input.id, 50);
  const type = cleanText(input.type, 10);
  if (!(ESTIMATE_TYPES as readonly string[]).includes(type)) throw new UserError("見積の種類が正しくありません。");
  if (type === "本見積" && !canDoContracts(user)) throw new UserError("本見積の作成・編集は管理者または協会会員のみ可能です。");
  const title = cleanText(input.title) || (type === "仮見積" ? "ドローン業務 仮見積書" : "ドローン業務 御見積書");
  const raw = (input.data && typeof input.data === "object" ? input.data : {}) as Record<string, unknown>;
  const config = await getSettings();
  // Provisional verdicts/categories come from the configured options, not from the request.
  // Association members: 本見積 keeps the flight conditions of its (approved) 仮見積.
  let memberSource: Estimate | null = null;
  if (type === "本見積" && !isAdmin(user)) {
    let sourceId = cleanText(input.sourceId, 50);
    if (id) {
      const { Estimates } = await backend().readMany(["Estimates"]);
      const row = Estimates.rows.find((r) => str(r.id) === id);
      if (!row) throw new UserError("対象の見積が見つかりません。");
      sourceId = toEstimate(row).sourceId;
    }
    memberSource = await assertApproved(sourceId, user);
  }
  const answers = memberSource ? memberSource.data.answers || [] : cleanAnswers(raw.answers).map((a) => {
    if (type !== "仮見積") return a;
    const opt = config.questions.find((q) => q.id === a.questionId)?.options.find((o) => o.id === a.optionId);
    return opt ? { ...a, verdict: opt.verdict, flightCategory: opt.flightCategory } : a;
  });
  const risks = type === "仮見積" ? risksOf(answers, config) : { risks: [], keys: [] };
  const tier = type === "仮見積" ? currentTier(config, validAnswerPrefix(config, answers)) : memberSource ? memberSource.data.tier || "" : cleanId(raw.tier);
  const cleaned = cleanLines(raw.lines);
  const nearLimit: string[] = [];
  // 仮見積: the tier discount is always recalculated; 本見積 keeps the admin's lines as entered.
  const lines = type === "仮見積" ? sortLines(withTierDiscount(applyPriceRules(cleaned.filter((l) => !l.auto), config, user, nearLimit), config, tier), config)
    : memberSource ? withTierDiscount(applyPriceRules(cleaned.filter((l) => !l.auto), config, user), config, tier)
    : applyPriceRules(cleaned, config, user);
  if (lines.length === 0) throw new UserError("見積項目を1つ以上入力してください。");
  const verdict: Verdict = type === "仮見積" ? worstVerdict(answers) : memberSource ? (raw.verdict === "ng" ? "ng" : memberSource.data.verdict || "ok") : VERDICTS.includes(raw.verdict as Verdict) ? (raw.verdict as Verdict) : "ok";
  if (type === "仮見積" && verdict === "ng") {
    auditWebhook(user, "ng_lock", "customer", cleanText(input.customerId, 50) || id, {
      reason: "飛行不可の条件が含まれるため仮見積を作成できません",
      answers: answers.filter((a) => a.verdict === "ng").map((a) => `${a.question}：${a.answer}`),
    });
  }
  if (type === "仮見積" && verdict === "ng") throw new UserError("飛行不可の条件が含まれるため、仮見積を作成できません。");
  const data: EstimateData = {
    answers,
    verdict,
    // Members may only make the final judgment stricter than the approved 仮見積.
    flightCategory: memberSource ? Math.max(memberSource.data.flightCategory ?? maxCategory(answers), raw.flightCategory === undefined ? 0 : cleanCategory(raw.flightCategory)) : type === "仮見積" || raw.flightCategory === undefined ? maxCategory(answers) : cleanCategory(raw.flightCategory),
    planId: cleanId(raw.planId),
    tier,
    lines,
    location: cleanText(raw.location, 300),
    workDate: cleanText(raw.workDate, 100),
    validUntil: cleanText(raw.validUntil, 20),
    memo: cleanText(raw.memo, 3000),
    judgeMemo: cleanText(raw.judgeMemo, 3000),
  };
  const amount = sumLines(lines);
  if (amount < 0) throw new UserError("合計金額がマイナスになっています。");
  const now = nowString();

  const saved = await withLock(async () => {
    if (id) {
      const { Estimates } = await backend().readMany(["Estimates"]);
      const row = Estimates.rows.find((r) => str(r.id) === id);
      if (!row) throw new UserError("対象の見積が見つかりません。");
      const current = toEstimate(row);
      await loadCustomerRow(current.customerId, user);
      if (current.type !== type) throw new UserError("見積の種類は変更できません。");
      if (type === "本見積" && !isAdmin(user)) await assertApproved(current.id, user);
      data.approval = nextApproval(current.data?.approval, risks);
      const date = cleanDate(input.date);
      await backend().updateCells("Estimates", row._row, { date, title, amount, details: JSON.stringify(toDetails(lines)), data: JSON.stringify(data), updatedAt: now });
      return { ...current, date, title, amount, details: toDetails(lines), data, updatedAt: now };
    }
    const customerId = cleanText(input.customerId, 50);
    await loadCustomerRow(customerId, user);
    if (type === "本見積" && !isAdmin(user)) {
      const src = await assertApproved(cleanText(input.sourceId, 50), user);
      if (src.customerId !== customerId) throw new UserError("元の仮見積が別の顧客のものです。");
    }
    data.approval = nextApproval(undefined, risks);
    const estimate: Estimate = {
      id: newId("E"),
      customerId,
      date: cleanDate(input.date),
      title,
      amount,
      type,
      details: toDetails(lines),
      sourceId: cleanText(input.sourceId, 50),
      data,
      createdAt: now,
      updatedAt: now,
    };
    await backend().append("Estimates", { ...estimate, details: JSON.stringify(estimate.details), data: JSON.stringify(data) });
    await refreshCustomerStatus(customerId);
    return estimate;
  });
  if (nearLimit.length) {
    auditWebhook(user, "discount_near_limit", "estimate", saved.id, { items: nearLimit, discount_limit_pct: -salesLimits(config, user).down, amount: saved.amount });
  }
  return saved;
}

function cleanContractData(raw: Record<string, unknown>): ContractData {
  return {
    lines: cleanLines(raw.lines),
    paymentDue: cleanText(raw.paymentDue, 20),
    paymentMethod: cleanText(raw.paymentMethod, 200),
    workDate: cleanText(raw.workDate, 100),
    workPlace: cleanText(raw.workPlace, 300),
    deliverables: cleanText(raw.deliverables, 1000),
    terms: cleanText(raw.terms, 10000),
    notes: cleanText(raw.notes, 3000),
    reserveDate: cleanText(raw.reserveDate, 100),
    latitude: /^-?\d{1,3}(\.\d+)?$/.test(cleanText(raw.latitude, 20)) ? cleanText(raw.latitude, 20) : "",
    longitude: /^-?\d{1,3}(\.\d+)?$/.test(cleanText(raw.longitude, 20)) ? cleanText(raw.longitude, 20) : "",
    aircraft: cleanText(raw.aircraft, 300),
    training7h: raw.training7h === true,
    minSkillRank: cleanText(raw.minSkillRank, 30),
  };
}

export async function setParentFlightPlanId(contractId: string, planId: string) {
  await withLock(async () => {
    const { Contracts } = await backend().readMany(["Contracts"]);
    const row = Contracts.rows.find((r) => str(r.id) === contractId);
    if (row) await backend().updateCells("Contracts", row._row, { parentFlightPlanId: planId.slice(0, 100) });
  });
}

const lineKey = (l: { name: string; unitPrice: number; qty: number }) => JSON.stringify([l.name, l.unitPrice, l.qty]);
/** Same items and amounts; order does not matter. */
const sameLines = (a: Line[], b: Line[]) => JSON.stringify(a.map(lineKey).sort()) === JSON.stringify(b.map(lineKey).sort());

export async function saveContract(input: Record<string, unknown>, user: User): Promise<Contract> {
  const id = cleanText(input.id, 50);
  const title = cleanText(input.title) || "ドローン業務委託契約書";
  if (!canDoContracts(user)) throw new UserError("契約の作成・編集は管理者または協会会員のみ可能です。");
  const data = cleanContractData((input.data && typeof input.data === "object" ? input.data : {}) as Record<string, unknown>);
  if (data.lines.length === 0) throw new UserError("契約項目がありません。");
  const amount = sumLines(data.lines);
  if (amount < 0) throw new UserError("契約金額がマイナスになっています。");
  const confirm = input.confirm === true;
  if (confirm && !data.paymentDue) throw new UserError("入金期日を入力してください。");
  const status: ContractStatus = confirm ? "confirmed" : "draft";
  const now = nowString();
  const date = cleanDate(input.date);

  return withLock(async () => {
    let contract: Contract;
    if (id) {
      const { Contracts } = await backend().readMany(["Contracts"]);
      const row = Contracts.rows.find((r) => str(r.id) === id);
      if (!row) throw new UserError("対象の契約が見つかりません。");
      const current = toContract(row);
      await loadCustomerRow(current.customerId, user);
      if (current.status === "confirmed") throw new UserError("確定済みの契約は編集できません。");
      if (!isAdmin(user)) {
        // Association members contract exactly the approved 本見積 amounts.
        const est = await assertApproved(current.estimateId, user);
        if (est.data.verdict === "ng") throw new UserError("飛行不可と判断した本見積では契約できません。");
        if (!sameLines(data.lines, est.data.lines)) throw new UserError("元の本見積の内容と契約の明細が違います。本見積から契約を作り直してください。");
      }
      contract = { ...current, date, title, amount, data, status, updatedAt: now, confirmedAt: confirm ? now : "" };
      await backend().updateCells("Contracts", row._row, {
        date,
        title,
        amount,
        status,
        data: JSON.stringify(data),
        updatedAt: now,
        confirmedAt: contract.confirmedAt,
      });
    } else {
      const customerId = cleanText(input.customerId, 50);
      await loadCustomerRow(customerId, user);
      if (!isAdmin(user)) {
        const est = await assertApproved(cleanText(input.estimateId, 50), user);
        if (est.type !== "本見積" || est.customerId !== customerId) throw new UserError("協会会員の契約は、この顧客の本見積から作成してください。");
        if (est.data.verdict === "ng") throw new UserError("飛行不可と判断した本見積では契約できません。");
        if (!sameLines(data.lines, est.data.lines)) throw new UserError("元の本見積の内容と契約の明細が違います。本見積から契約を作り直してください。");
      }
      contract = {
        id: newId("K"),
        customerId,
        date,
        title,
        amount,
        estimateId: cleanText(input.estimateId, 50),
        status,
        data,
        createdAt: now,
        updatedAt: now,
        confirmedAt: confirm ? now : "",
        parentFlightPlanId: "",
      };
      await backend().append("Contracts", { ...contract, data: JSON.stringify(data) });
    }
    await refreshCustomerStatus(contract.customerId);
    if (confirm) sendConfirmedWebhook(contract, user);
    return contract;
  });
}
