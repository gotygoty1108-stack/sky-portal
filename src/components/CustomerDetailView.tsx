"use client";

import { ArrowLeft, Calculator, Calendar, Eye, FileCheck, FileText, Info, Mail, MapPin, Pencil, Phone, Plane, Plus, Settings, Trash2, User as UserIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { formatDate, yen } from "@/lib/format";
import { withTax, type ContractData, type EstimateConfig } from "@/lib/estimate";
import { canApprove, canDoContracts, formatMinutes, ROLE_ADMIN, type Contract, type Customer, type Estimate, type User } from "@/lib/types";
import { CategoryBadge, DocumentPreview, VerdictBadge, type PrintDoc } from "./estimate-ui";
import { Badge, Button, Card, statusBadgeType } from "./ui";
import { DeleteDialog, type DeleteTarget } from "./DeleteDialog";
import { api } from "@/lib/api";

type Tab = "info" | "records" | "documents";
const TABS: { key: Tab; label: string }[] = [
  { key: "info", label: "基本情報" },
  { key: "records", label: "業務請負記録" },
  { key: "documents", label: "見積・契約管理" },
];

function InfoItem({ label, icon, children, wide }: { label: string; icon: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "md:col-span-2" : ""}>
      <div className="block text-xs font-bold text-slate-400 mb-1 tracking-wider">{label}</div>
      <div className="flex items-center text-slate-800 bg-slate-50 p-3 rounded-lg border border-slate-100 break-all">
        <span className="text-slate-400 mr-3 shrink-0">{icon}</span>
        {children}
      </div>
    </div>
  );
}

function contractDoc(c: Contract): PrintDoc {
  const data: ContractData = c.data || {
    lines: [{ name: c.title, unitPrice: c.amount, qty: 1, unit: "式" }],
    paymentDue: "",
    paymentMethod: "",
    workDate: "",
    workPlace: "",
    deliverables: "",
    terms: "",
    notes: "",
  };
  return { kind: "contract", docNo: c.id, date: c.date, title: c.title, data, confirmed: c.status === "confirmed", confirmedAt: c.confirmedAt };
}

function estimateDoc(e: Estimate): PrintDoc {
  return { kind: e.type === "本見積" ? "final" : "provisional", docNo: e.id, date: e.date, title: e.title, data: e.data };
}

function SmallAction({ onClick, children, disabled, color = "text-blue-600" }: { onClick: () => void; children: ReactNode; disabled?: boolean; color?: string }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`text-xs font-bold ${color} hover:underline disabled:opacity-40 disabled:no-underline flex items-center gap-1`}
    >
      {children}
    </button>
  );
}

function EstimateCard({
  est,
  taxRate,
  actions,
}: {
  est: Estimate;
  taxRate: number;
  actions: ReactNode;
}) {
  const { total } = withTax(est.amount, taxRate);
  return (
    <Card className={`p-4 ${est.type === "本見積" ? "border-l-4 border-l-blue-500" : ""}`}>
      <div className="flex justify-between items-start gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <Badge type={est.type === "本見積" ? "primary" : "default"}>{est.type || "見積"}</Badge>
          {est.data.verdict && <VerdictBadge verdict={est.data.verdict} />}
          <CategoryBadge category={est.data.flightCategory} />
          <span className="font-bold text-slate-800 truncate">{est.title}</span>
        </div>
      </div>
      <div className="flex justify-between items-end mt-2">
        <span className="text-xs text-slate-400 font-mono flex items-center gap-1">
          <Calendar className="w-3 h-3" />
          {formatDate(est.date)}・{est.id}
        </span>
        <span className="font-bold text-slate-800 text-lg">
          {yen(total)}
          <span className="text-xs text-slate-400 font-normal ml-1">(税込)</span>
        </span>
      </div>
      {est.sourceId && <div className="text-[11px] text-slate-400 mt-1">元の仮見積：{est.sourceId}</div>}
      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 pt-3 border-t border-slate-100">{actions}</div>
    </Card>
  );
}

export function CustomerDetailView({
  user,
  customer,
  readOnly,
  config,
  onBack,
  onEditCustomer,
  onOpenRecord,
  onOpenProvisional,
  onOpenFinal,
  onOpenContract,
  onDeleted,
  onRefresh,
}: {
  user: User;
  customer: Customer;
  readOnly: boolean;
  config: EstimateConfig;
  onBack: () => void;
  onEditCustomer: () => void;
  onOpenRecord: (target: { id?: string; sourceId?: string }) => void;
  onOpenProvisional: (id: string | null) => void;
  onOpenFinal: (target: { id?: string; sourceId?: string }) => void;
  onOpenContract: (target: { id?: string; sourceId?: string }) => void;
  onDeleted: (target: DeleteTarget) => void;
  onRefresh: () => Promise<void> | void;
}) {
  const [activeTab, setActiveTab] = useState<Tab>("info");
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null);
  const [printing, setPrinting] = useState<PrintDoc | null>(null);
  const isAdmin = user.role === ROLE_ADMIN;
  const canDocs = canDoContracts(user);
  const locked = (est: Estimate) => !isAdmin && !!est.data?.approval && est.data.approval.status !== "approved";

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      <button onClick={onBack} className="flex items-center text-slate-500 hover:text-blue-600 transition-colors font-medium">
        <ArrowLeft className="w-4 h-4 mr-1" /> 顧客一覧へ戻る
      </button>

      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3 mb-2">
            <h2 className="text-2xl sm:text-3xl font-bold text-slate-800 break-all">{customer.name}</h2>
            <Badge type={statusBadgeType(customer.status)}>{customer.status || "未設定"}</Badge>
          </div>
          <p className="text-slate-500 font-mono text-sm">{customer.id}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" icon={Settings} onClick={onEditCustomer} disabled={readOnly}>
            編集
          </Button>
          {isAdmin && (
            <Button variant="secondary" icon={Trash2} className="!text-red-600" onClick={() => setDeleting({ kind: "customer", id: customer.id, label: customer.name })} disabled={readOnly}>
              削除
            </Button>
          )}
          <Button icon={Calculator} onClick={() => onOpenProvisional(null)} disabled={readOnly}>
            仮見積もり作成
          </Button>
        </div>
      </div>

      <div className="border-b border-slate-200 bg-white rounded-t-xl px-2 overflow-x-auto">
        <nav className="-mb-px flex space-x-6 sm:space-x-8">
          {TABS.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`whitespace-nowrap py-4 px-2 border-b-2 font-medium text-sm transition-colors ${
                activeTab === tab.key ? "border-blue-500 text-blue-600" : "border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </div>

      <div className="py-2">
        {activeTab === "info" && (
          <Card className="p-6">
            <h3 className="text-lg font-bold text-slate-800 mb-6 flex items-center gap-2">
              <Info className="w-5 h-5 text-blue-500" /> 連絡先・企業情報
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <InfoItem label="担当者名" icon={<UserIcon className="w-5 h-5" />}>
                {customer.contactPerson || "-"}
              </InfoItem>
              <InfoItem label="フリガナ" icon={<span className="font-bold text-xl leading-none w-5 text-center inline-block">ア</span>}>
                {customer.kana || "-"}
              </InfoItem>
              <InfoItem label="電話番号" icon={<Phone className="w-5 h-5" />}>
                {customer.phone ? (
                  <a href={`tel:${customer.phone}`} className="text-blue-600 hover:underline">
                    {customer.phone}
                  </a>
                ) : (
                  "-"
                )}
              </InfoItem>
              <InfoItem label="メールアドレス" icon={<Mail className="w-5 h-5" />}>
                {customer.email ? (
                  <a href={`mailto:${customer.email}`} className="text-blue-600 hover:underline">
                    {customer.email}
                  </a>
                ) : (
                  "-"
                )}
              </InfoItem>
              <InfoItem label="所在地" icon={<MapPin className="w-5 h-5" />} wide>
                {customer.address || "-"}
              </InfoItem>
            </div>
          </Card>
        )}

        {activeTab === "records" && (
          <div className="space-y-4">
            {canDocs && (
              <div className="flex flex-wrap justify-end items-center gap-3">
                {customer.contracts.some((k) => k.status === "confirmed") && (
                  <span className="text-xs text-slate-500">確定済み契約の「業務記録を作成」から、契約内容を入れた状態で作成できます。</span>
                )}
                <Button variant="secondary" icon={Plus} onClick={() => onOpenRecord({})} disabled={readOnly}>
                  記録を追加（白紙から）
                </Button>
              </div>
            )}
            {customer.records.length === 0 ? (
              <Card className="py-12 text-center border-dashed">
                <FileText className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                <p className="text-slate-500">記録がありません。</p>
              </Card>
            ) : (
              customer.records.map((record) => (
                <Card key={record.id} className="p-5 border-l-4 border-l-blue-500">
                  <div className="flex justify-between items-start gap-3 mb-3">
                    <h4 className="font-bold text-slate-800 text-lg break-all">{record.title}</h4>
                    <span className="text-sm bg-slate-100 px-2 py-1 rounded text-slate-600 font-mono whitespace-nowrap">{formatDate(record.date)}</span>
                  </div>
                  {record.content && <p className="text-slate-600 text-sm whitespace-pre-wrap leading-relaxed bg-slate-50 p-3 rounded break-all">{record.content}</p>}
                  {record.flights.length > 0 && (
                    <div className="mt-3 overflow-x-auto">
                      <div className="text-xs font-bold text-slate-500 mb-1 flex items-center gap-1">
                        <Plane className="w-3.5 h-3.5" /> 飛行記録 {record.flights.length}回・合計 {formatMinutes(record.flights.reduce((s, f) => s + (f.minutes || 0), 0))}
                      </div>
                      <table className="w-full text-xs min-w-[560px]">
                        <thead>
                          <tr className="text-slate-500 border-b border-slate-200">
                            <th className="text-left py-1">飛行日</th>
                            <th className="text-left py-1">場所</th>
                            <th className="text-left py-1">時刻</th>
                            <th className="text-right py-1">時間</th>
                            <th className="text-left py-1 pl-3">内容</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {record.flights.map((f, i) => (
                            <tr key={i}>
                              <td className="py-1 whitespace-nowrap">{formatDate(f.date)}</td>
                              <td className="py-1">{f.place}</td>
                              <td className="py-1 whitespace-nowrap">
                                {f.startTime}
                                {f.endTime && `〜${f.endTime}`}
                              </td>
                              <td className="py-1 text-right whitespace-nowrap">{formatMinutes(f.minutes || 0)}</td>
                              <td className="py-1 pl-3 whitespace-pre-wrap">{f.content}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {canDocs && (
                    <div className="flex gap-4 mt-3 pt-3 border-t border-slate-100">
                      <SmallAction disabled={readOnly} onClick={() => onOpenRecord({ id: record.id })}>
                        <Pencil className="w-3.5 h-3.5" /> 編集・飛行記録の追加
                      </SmallAction>
                      {isAdmin && <SmallAction disabled={readOnly} onClick={() => setDeleting({ kind: "record", id: record.id, label: record.title || record.id })} color="text-red-600">
                        <Trash2 className="w-3.5 h-3.5" /> 削除
                      </SmallAction>}
                      {record.contractId && <span className="text-[11px] text-slate-400">元の契約：{record.contractId}</span>}
                    </div>
                  )}
                </Card>
              ))
            )}
          </div>
        )}

        {activeTab === "documents" && (
          <div className="grid md:grid-cols-2 gap-6">
            <div>
              <div className="flex justify-between items-center mb-4 bg-white p-3 rounded-lg shadow-sm border border-slate-200">
                <h3 className="font-bold text-slate-800 flex items-center gap-2">
                  <FileText className="w-5 h-5 text-blue-500" /> 見積履歴
                </h3>
                {isAdmin && (
                  <Button variant="ghost" className="text-blue-600 !px-2 !py-1" onClick={() => onOpenFinal({})} disabled={readOnly}>
                    ＋ 本見積（白紙から）
                  </Button>
                )}
              </div>
              <div className="space-y-3">
                {customer.estimates.length === 0 ? (
                  <div className="text-center p-6 bg-slate-50 rounded-lg border border-dashed border-slate-200">
                    <p className="text-slate-500 text-sm">見積履歴はありません。</p>
                  </div>
                ) : (
                  customer.estimates.map((est) => (
                    <EstimateCard
                      key={est.id}
                      est={est}
                      taxRate={config.taxRate}
                      actions={
                        <>
                          <SmallAction onClick={() => setPrinting(estimateDoc(est))}>
                            <Eye className="w-3.5 h-3.5" /> {est.type === "本見積" ? "見積書" : "お客様用"}表示・印刷
                          </SmallAction>
                          {(est.type !== "本見積" || canDocs) && (
                            <SmallAction
                              disabled={readOnly}
                              onClick={() => (est.type === "本見積" ? onOpenFinal({ id: est.id }) : onOpenProvisional(est.id))}
                            >
                              <Pencil className="w-3.5 h-3.5" /> 編集
                            </SmallAction>
                          )}
                          {est.type === "仮見積" && est.data?.approval && <ApprovalBar est={est} user={user} readOnly={readOnly} onDone={onRefresh} />}
                          {canDocs && est.type === "仮見積" && (
                            <SmallAction disabled={readOnly || locked(est)} onClick={() => onOpenFinal({ sourceId: est.id })} color="text-indigo-600">
                              <FileText className="w-3.5 h-3.5" /> この仮見積から本見積を作成
                            </SmallAction>
                          )}
                          {canDocs && est.type === "本見積" && (
                            <SmallAction disabled={readOnly} onClick={() => onOpenContract({ sourceId: est.id })} color="text-emerald-600">
                              <FileCheck className="w-3.5 h-3.5" /> この本見積で契約を作成
                            </SmallAction>
                          )}
                          {isAdmin && (
                            <SmallAction disabled={readOnly} onClick={() => setDeleting({ kind: "estimate", id: est.id, label: `${est.type || "見積"}「${est.title}」` })} color="text-red-600">
                              <Trash2 className="w-3.5 h-3.5" /> 削除
                            </SmallAction>
                          )}
                        </>
                      }
                    />
                  ))
                )}
              </div>
            </div>

            <div>
              <div className="flex justify-between items-center mb-4 bg-white p-3 rounded-lg shadow-sm border border-slate-200">
                <h3 className="font-bold text-slate-800 flex items-center gap-2">
                  <FileCheck className="w-5 h-5 text-emerald-500" /> 契約履歴
                </h3>
              </div>
              <div className="space-y-3">
                {customer.contracts.length === 0 ? (
                  <div className="text-center p-6 bg-slate-50 rounded-lg border border-dashed border-slate-200">
                    <p className="text-slate-500 text-sm">契約履歴はありません。</p>
                    <p className="text-slate-400 text-xs mt-1">契約は本見積の「この本見積で契約を作成」から作成します。</p>
                  </div>
                ) : (
                  customer.contracts.map((contract) => (
                    <Card key={contract.id} className="p-4 bg-emerald-50/30 border-emerald-100">
                      <div className="flex items-center gap-2 mb-2 flex-wrap">
                        <Badge type={contract.status === "confirmed" ? "success" : "warning"}>{contract.status === "confirmed" ? "契約確定" : "下書き"}</Badge>
                        <span className="font-bold text-slate-800 break-all">{contract.title}</span>
                        {contract.parentFlightPlanId && <span className="text-xs text-slate-500">協会の飛行計画ID：{contract.parentFlightPlanId}</span>}
                      </div>
                      <div className="flex justify-between items-end mt-2">
                        <span className="text-xs text-slate-400 font-mono flex items-center gap-1">
                          <Calendar className="w-3 h-3" />
                          {formatDate(contract.date)}・{contract.id}
                        </span>
                        <span className="font-bold text-emerald-700 text-lg">
                          {yen(withTax(contract.amount, config.taxRate).total)}
                          <span className="text-xs text-slate-400 font-normal ml-1">(税込)</span>
                        </span>
                      </div>
                      {contract.data?.paymentDue && <div className="text-xs text-slate-500 mt-1">入金期日：{formatDate(contract.data.paymentDue)}</div>}
                      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 pt-3 border-t border-emerald-100">
                        <SmallAction onClick={() => setPrinting(contractDoc(contract))} color="text-emerald-700">
                          <Eye className="w-3.5 h-3.5" /> 契約書を表示・印刷
                        </SmallAction>
                        {canDocs && contract.status === "confirmed" && (
                          <SmallAction disabled={readOnly} onClick={() => onOpenRecord({ sourceId: contract.id })} color="text-blue-600">
                            <Plus className="w-3.5 h-3.5" /> 業務記録を作成
                          </SmallAction>
                        )}
                        {canDocs && (
                          <SmallAction onClick={() => onOpenContract({ id: contract.id })} color="text-emerald-700" disabled={readOnly && contract.status !== "confirmed"}>
                            <Pencil className="w-3.5 h-3.5" /> {contract.status === "confirmed" ? "詳細" : "編集・契約確定"}
                          </SmallAction>
                        )}
                        {isAdmin && (
                          <SmallAction disabled={readOnly} onClick={() => setDeleting({ kind: "contract", id: contract.id, label: `契約「${contract.title}」` })} color="text-red-600">
                            <Trash2 className="w-3.5 h-3.5" /> 削除
                          </SmallAction>
                        )}
                      </div>
                    </Card>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {deleting && (
        <DeleteDialog
          target={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={(t) => {
            setDeleting(null);
            onDeleted(t);
          }}
        />
      )}
      {printing && <DocumentPreview doc={printing} customer={customer} config={config} onClose={() => setPrinting(null)} />}
    </div>
  );
}

const APPROVAL_LABEL = { locked: "Owner承認が必要", requested: "承認待ち", approved: "承認済み", rejected: "差し戻し" } as const;

function ApprovalBar({ est, user, readOnly, onDone }: { est: Estimate; user: User; readOnly: boolean; onDone: () => Promise<void> | void }) {
  const a = est.data.approval!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (action: "request" | "approve" | "reject") => {
    let reason = "";
    if (action === "reject") {
      reason = window.prompt("差し戻しの理由を入力してください") || "";
      if (!reason.trim()) return;
    }
    setBusy(true);
    setError("");
    try {
      await api("/api/approvals", { body: { estimateId: est.id, action, reason, requestedAt: a.requestedAt || "" } });
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const owner = canApprove(user);
  return (
    <div className="w-full rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900 space-y-1">
      <div className="font-bold">{APPROVAL_LABEL[a.status]}{a.requestedBy && a.status === "requested" ? `（申請：${a.requestedBy}）` : ""}</div>
      <div>対象：{a.risks.join(" / ")}</div>
      {a.status === "rejected" && a.reason && <div>理由：{a.reason}</div>}
      {a.status === "approved" && a.reviewedBy && <div>承認：{a.reviewedBy}（{a.reviewedAt}）</div>}
      <div className="flex gap-3">
        {!owner && user.sso && (a.status === "locked" || a.status === "rejected") && (
          <button className="font-bold text-blue-700 disabled:opacity-50" disabled={busy || readOnly} onClick={() => run("request")}>承認を申請</button>
        )}
        {owner && a.status === "requested" && (
          <>
            <button className="font-bold text-emerald-700 disabled:opacity-50" disabled={busy || readOnly} onClick={() => run("approve")}>承認する</button>
            <button className="font-bold text-red-700 disabled:opacity-50" disabled={busy || readOnly} onClick={() => run("reject")}>差し戻す</button>
          </>
        )}
      </div>
      {error && <div className="text-red-700">{error}</div>}
    </div>
  );
}
