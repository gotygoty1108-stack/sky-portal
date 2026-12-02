import bcrypt from "bcryptjs";
import { randomInt } from "crypto";
import { backend, type Cell, type Row } from "./backend";
import { getSettings, UserError, withLock } from "./portal";
import { ROLE_ADMIN, ROLE_SALES, type Account, type User, type UserLimits } from "@/lib/types";

const str = (v: Cell | undefined) => (v === undefined || v === null ? "" : String(v));
const isHash = (v: string) => /^\$2[aby]\$/.test(v);
const TEMP = "temp";

function nowString(): string {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.toISOString().replace("T", " ").slice(0, 19).replace(/-/g, "/");
}

function toAccount(r: Row): Account {
  const role = parseInt(str(r.role), 10);
  return {
    id: str(r.id),
    name: str(r.name) || str(r.id),
    role: Number.isFinite(role) ? role : ROLE_SALES,
    team: str(r.team).trim(),
    pending: str(r.status) === TEMP,
    updatedAt: str(r.updatedAt),
  };
}

function tempPassword(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return Array.from({ length: 10 }, () => chars[randomInt(chars.length)]).join("");
}

const hash = (pw: string) => bcrypt.hash(pw, 10);
const sessionVersion = (stored: string) => stored.slice(-16);

export type LoginResult = { user: User; v: string };

function toUser(a: Account, r?: Row): User {
  const limits = r ? parseLimits(str(r.permissions)) : null;
  return {
    id: a.id,
    name: a.name,
    role: r && str(r.source) === SSO ? ROLE_SALES : a.role,
    team: a.team,
    ...(r && str(r.source) === SSO && ssoFlag(str(r.permissions), "sky_lead") ? { lead: true } : {}),
    ...(r && str(r.source) === SSO && ssoFlag(str(r.permissions), "sky_approver") ? { approver: true } : {}),
    ...(a.pending ? { mustSetPassword: true } : {}),
    ...(r && str(r.source) === SSO ? { sso: true } : {}),
    ...(limits ? { limits } : {}),
  };
}

const SSO = "sso";

function ssoFlag(json: string, key: "sky_lead" | "sky_approver"): boolean {
  try {
    return JSON.parse(json)?.[key] === true;
  } catch {
    return false;
  }
}

function parseLimits(json: string): UserLimits | null {
  try {
    const p = JSON.parse(json);
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const down = n(p?.discount_limit_pct);
    const up = n(p?.markup_limit_pct);
    if (down === null || up === null) return null;
    return { discountPct: Math.min(100, Math.abs(down)), markupPct: Math.min(1000, Math.abs(up)), incentiveRate: Math.max(0, Math.min(1, n(p?.incentive_rate) ?? 0)) };
  } catch {
    return null;
  }
}

/** Incentive rate stored for an account (0 when unknown). */
export async function incentiveRateOf(id: string): Promise<number> {
  const { Accounts } = await backend().readMany(["Accounts"]);
  const row = Accounts.rows.find((a) => str(a.id) === id);
  return (row && parseLimits(str(row.permissions))?.incentiveRate) || 0;
}

export type SsoProfile = {
  user: { user_id: string; name: string; nickname?: string; email?: string };
  team: { team_id: string; team_name: string };
  role: string;
  permissions: Record<string, unknown>;
};

/** Just-in-time provisioning: creates or updates the account for a parent-system member and fixes its team. */
export async function ssoLogin(p: SsoProfile, teamName: string): Promise<LoginResult> {
  const id = String(p.user.user_id || "").trim().slice(0, 50);
  if (!/^[A-Za-z0-9_-]{2,50}$/.test(id)) throw new UserError("親システムの会員IDが正しくありません。");
  const name = String(p.user.name || p.user.nickname || id).trim().slice(0, 50);
  // Association members never get portal admin rights; the Owner ("admin") becomes the team lead.
  const role = ROLE_SALES;
  const values = {
    name,
    team: teamName,
    role,
    email: String(p.user.email || "").slice(0, 200),
    nickname: String(p.user.nickname || "").slice(0, 50),
    source: SSO,
    permissions: JSON.stringify({
      ...(p.permissions || {}),
      sky_lead: p.role === "admin" || p.permissions?.association_role === "Admin",
      sky_approver: p.role === "admin",
    }).slice(0, 2000),
  };
  const unusable = await hash(tempPassword() + tempPassword());
  return withLock(async () => {
    const { Accounts } = await backend().readMany(["Accounts"]);
    const row = Accounts.rows.find((a) => str(a.id) === id);
    const now = nowString();
    if (row && str(row.source) !== SSO) throw new UserError(`ID「${id}」は既存のアカウントで使われています。管理者に連絡してください。`);
    let stored = row ? str(row.password) : "";
    if (row && isHash(stored)) {
      await backend().updateCells("Accounts", row._row, { ...values, updatedAt: now });
    } else {
      stored = unusable;
      if (row) await backend().updateCells("Accounts", row._row, { ...values, password: stored, status: "active", updatedAt: now });
      else await backend().append("Accounts", { id, password: stored, status: "active", updatedAt: now, ...values });
    }
    const fresh = { ...(row || {}), id, ...values, password: stored, status: "active", _row: row?._row ?? 0 } as Row;
    return { user: toUser(toAccount(fresh), fresh), v: sessionVersion(stored) };
  });
}

/** Returns the current user for a session, or null if the account is gone or its password changed since login. */
export async function refreshUser(id: string, v: string): Promise<User | null> {
  const { Accounts } = await backend().readMany(["Accounts"]);
  const row = Accounts.rows.find((a) => str(a.id) === id);
  const stored = row ? str(row.password) : "";
  if (!row || !isHash(stored) || sessionVersion(stored) !== v) return null;
  return toUser(toAccount(row), row);
}

/** Verifies the password; plain-text passwords from older sheets are upgraded to a hash on first login. */
export async function login(userId: string, password: string): Promise<LoginResult | null> {
  const { Accounts } = await backend().readMany(["Accounts"]);
  const row = Accounts.rows.find((a) => str(a.id) === userId);
  if (!row || str(row.source) === SSO) return null;
  const stored = str(row.password);
  if (!stored) return null;
  if (isHash(stored)) {
    if (!(await bcrypt.compare(password, stored))) return null;
    return { user: toUser(toAccount(row), row), v: sessionVersion(stored) };
  }
  if (stored !== password) return null;
  const hashed = await hash(password);
  return withLock(async () => {
    // Re-read so a reset that happened meanwhile is not overwritten.
    const fresh = (await backend().readMany(["Accounts"])).Accounts.rows.find((a) => str(a.id) === userId);
    if (!fresh || str(fresh.password) !== stored) return null;
    await backend().updateCells("Accounts", fresh._row, { password: hashed, updatedAt: nowString() });
    return { user: toUser(toAccount(fresh), fresh), v: sessionVersion(hashed) };
  });
}

export async function listAccounts(): Promise<Account[]> {
  const { Accounts } = await backend().readMany(["Accounts"]);
  return Accounts.rows.filter((r) => str(r.id)).map(toAccount);
}

async function cleanTeam(v: unknown, current = ""): Promise<string> {
  const team = typeof v === "string" ? v.trim().slice(0, 50) : "";
  if (!team || team === current) return team;
  const { teams } = await getSettings();
  if (!teams.includes(team)) throw new UserError("チームは管理者設定の「チーム」で登録したものから選んでください。");
  return team;
}

function cleanRole(v: unknown): number {
  return Number(v) === ROLE_ADMIN ? ROLE_ADMIN : ROLE_SALES;
}

function cleanName(v: unknown): string {
  const name = typeof v === "string" ? v.trim().slice(0, 50) : "";
  if (!name) throw new UserError("名前を入力してください。");
  return name;
}

/** Issues a temporary account; the user sets the real password on first login. */
export async function createAccount(input: Record<string, unknown>): Promise<{ account: Account; tempPassword: string }> {
  const name = cleanName(input.name);
  const team = await cleanTeam(input.team);
  const role = cleanRole(input.role);
  const pw = tempPassword();
  const hashed = await hash(pw);
  return withLock(async () => {
    const { Accounts } = await backend().readMany(["Accounts"]);
    const maxNo = Accounts.rows.reduce((max, r) => {
      const m = /^sky-(\d+)$/.exec(str(r.id));
      return m ? Math.max(max, parseInt(m[1], 10)) : max;
    }, 0);
    const id = `sky-${String(maxNo + 1).padStart(3, "0")}`;
    const now = nowString();
    await backend().append("Accounts", { id, password: hashed, team, name, role, status: TEMP, updatedAt: now });
    return { account: { id, name, team, role, pending: true, updatedAt: now }, tempPassword: pw };
  });
}

export async function updateAccount(input: Record<string, unknown>, admin: User): Promise<Account> {
  const id = typeof input.id === "string" ? input.id : "";
  const name = cleanName(input.name);
  const role = cleanRole(input.role);
  if (id === admin.id && role !== ROLE_ADMIN) throw new UserError("自分自身の管理者権限は外せません。");
  return withLock(async () => {
    const { Accounts } = await backend().readMany(["Accounts"]);
    const row = Accounts.rows.find((r) => str(r.id) === id);
    if (!row) throw new UserError("アカウントが見つかりません。");
    const team = await cleanTeam(input.team, str(row.team).trim());
    const newId = typeof input.newId === "string" && input.newId.trim() ? input.newId.trim() : id;
    if (newId !== id && str(row.source) === SSO) throw new UserError("協会アカウント（SSO）のIDは変更できません。");
    if (newId !== id) {
      if (!/^[A-Za-z0-9_-]{2,30}$/.test(newId)) throw new UserError("IDは半角英数字・ハイフン・アンダーバーの2〜30文字で入力してください。");
      if (Accounts.rows.some((r) => str(r.id) === newId)) throw new UserError(`ID「${newId}」はすでに使われています。`);
    }
    const now = nowString();
    await backend().updateCells("Accounts", row._row, { id: newId, name, team, role, updatedAt: now });
    return { ...toAccount(row), id: newId, name, team, role, updatedAt: now };
  });
}

export async function resetPassword(input: Record<string, unknown>): Promise<{ account: Account; tempPassword: string }> {
  const id = typeof input.id === "string" ? input.id : "";
  const pw = tempPassword();
  const hashed = await hash(pw);
  return withLock(async () => {
    const { Accounts } = await backend().readMany(["Accounts"]);
    const row = Accounts.rows.find((r) => str(r.id) === id);
    if (!row) throw new UserError("アカウントが見つかりません。");
    if (str(row.source) === SSO) throw new UserError("協会アカウント（SSO）はパスワードを使いません。協会システムからログインしてください。");
    const now = nowString();
    await backend().updateCells("Accounts", row._row, { password: hashed, status: TEMP, updatedAt: now });
    return { account: { ...toAccount(row), pending: true, updatedAt: now }, tempPassword: pw };
  });
}

/** Completes registration: replaces the temporary password with the user's own. */
export async function setOwnPassword(user: User, password: unknown): Promise<LoginResult> {
  if (!user.mustSetPassword) throw new UserError("パスワードはすでに登録済みです。");
  const pw = typeof password === "string" ? password : "";
  if (pw.length < 8 || Buffer.byteLength(pw, "utf8") > 72) throw new UserError("パスワードは8文字以上・72バイト以内（半角72文字以内）で入力してください。");
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw new UserError("パスワードには英字と数字の両方を含めてください。");
  const hashed = await hash(pw);
  return withLock(async () => {
    const { Accounts } = await backend().readMany(["Accounts"]);
    const row = Accounts.rows.find((r) => str(r.id) === user.id);
    if (!row) throw new UserError("アカウントが見つかりません。");
    if (str(row.status) !== TEMP) throw new UserError("パスワードはすでに登録済みです。");
    await backend().updateCells("Accounts", row._row, { password: hashed, status: "active", updatedAt: nowString() });
    const a = toAccount(row);
    return { user: toUser({ ...a, pending: false }, row), v: sessionVersion(hashed) };
  });
}
