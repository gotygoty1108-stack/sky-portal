import { CATEGORY_LABEL, VERDICT_LABEL, linesCost, sumLines, withTax, type Line, type Verdict } from "@/lib/estimate";
import type { Contract, User } from "@/lib/types";
import { incentiveRateOf } from "./accounts";
import { backend } from "./backend";
import { integrationConfig, sendWebhook } from "./integration";
import { getSettings, setParentFlightPlanId } from "./portal";

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

function count(lines: Line[], test: (name: string) => boolean) {
  return lines.filter((l) => !l.discount && test(l.name)).reduce((n, l) => n + Math.round(l.qty), 0);
}

/** Sends `estimate.confirmed` for a confirmed contract and stores the returned flight plan id. */
export function sendConfirmedWebhook(contract: Contract, executor: User) {
  if (!contract.data) return;
  sendWebhook(
    () => confirmedPayload(contract, executor),
    async (r) => {
      if (r.parent_flight_plan_id) await setParentFlightPlanId(contract.id, String(r.parent_flight_plan_id));
    },
  );
}

/** Builds the full `estimate.confirmed` payload (server-side cost and gross profit). */
export async function confirmedPayload(contract: Contract, executor: User): Promise<Record<string, unknown>> {
  const data = contract.data!;
  const [config, t] = await Promise.all([getSettings(), backend().readMany(["Customers", "Estimates"])]);
  const customer = t.Customers.rows.find((r) => str(r.id) === contract.customerId);
  const est = t.Estimates.rows.find((r) => str(r.id) === contract.estimateId);
  let ed: { answers?: { question: string; answer: string; verdict: Verdict }[]; verdict?: Verdict; flightCategory?: number; tier?: string } = {};
  try {
    ed = JSON.parse(str(est?.data)) || {};
  } catch {
    ed = {};
  }
  const answers = ed.answers || [];
  const text = answers.map((a) => `${a.question} ${a.answer}`).join("\n");
  const tier = config.tiers.find((x) => x.id === ed.tier);
  const subtotal = sumLines(data.lines);
  const { tax, total } = withTax(subtotal, config.taxRate);
  const baseCost = linesCost(data.lines, config);
  const grossProfit = subtotal - baseCost;
  const owner = str(customer?.owner);
  const rate = owner ? await incentiveRateOf(owner) : 0;
  const pilots = count(data.lines, (n) => /操縦/.test(n));
  return {
    event: "estimate.confirmed",
    team_id: integrationConfig().teamId,
    executor: { user_id: executor.id, name: executor.name },
    project: {
      sky_portal_contract_id: contract.id,
      sky_portal_estimate_id: contract.estimateId,
      title: contract.title,
      customer_name: str(customer?.name),
      customer_tier: tier && /教育|非営利/.test(tier.label) ? "EDUCATION" : "CORPORATE",
      schedule: data.workDate,
      reserve_date: data.reserveDate || "",
      location: data.workPlace,
      coordinates: data.latitude && data.longitude ? { lat: Number(data.latitude), lng: Number(data.longitude) } : null,
    },
    flight_assessment: {
      status: ed.verdict || "ok",
      status_label: VERDICT_LABEL[ed.verdict || "ok"],
      flight_category: ed.flightCategory || 0,
      category_label: CATEGORY_LABEL[ed.flightCategory || 0] || "",
      specific_flights: { did: /DID(?!外)|人口集中地区(?!外)/.test(text), night: /夜間/.test(text), bvlos: /目視外/.test(text) },
      access_control_required: /立入|管理/.test(text) || (ed.flightCategory || 0) >= 2,
      aircraft_model: data.aircraft || "",
    },
    staff_requirements: {
      pilot_count: Math.max(1, pilots),
      safety_manager_count: count(data.lines, (n) => !/補助/.test(n) && /安全管理者/.test(n)),
      assistant_count: count(data.lines, (n) => /補助/.test(n)),
      requires_7h_safety_cert: data.training7h === true,
      min_skill_rank: data.minSkillRank || "",
    },
    pricing: {
      lines: data.lines.map((l) => ({ name: l.name, unit_price: l.unitPrice, qty: l.qty, unit: l.unit, discount: l.discount === true })),
      subtotal_excl_tax: subtotal,
      tax,
      total_incl_tax: total,
      base_cost: baseCost,
      gross_profit: grossProfit,
      incentive_rate: rate,
      incentive_amount: Math.max(0, Math.round(grossProfit * rate)),
    },
    applied_clauses: [tier?.note, data.terms].filter(Boolean),
  };
}
