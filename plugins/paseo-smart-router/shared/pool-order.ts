import type { CandidateEvaluation } from "./routing-engine";

type Purpose = "design" | "review" | "route";

function urgency(pool: CandidateEvaluation): number {
  // Fixed precision keeps near ties transitive across three or more accounts.
  return pool.burnUrgency === null ? -1 : Math.round(pool.burnUrgency * 10) / 10;
}

/** Compare interchangeable, already admitted pools. Negative means a wins. */
export function poolOrder(a: CandidateEvaluation, b: CandidateEvaluation, purpose: Purpose = "route") {
  const credit = Number(a.usingCreditsBurn === true) - Number(b.usingCreditsBurn === true);
  if (credit) return { order: credit, reason: "subscription before credits" };

  const tight = (pool: CandidateEvaluation) => Number((pool.sessionUsedPct ?? 0) >= 95);
  const short = tight(a) - tight(b);
  if (short) return { order: short, reason: "5h headroom" };

  if (a.isExpiring !== b.isExpiring) return { order: a.isExpiring ? -1 : 1, reason: "EDF" };
  if (a.isExpiring && a.deadlineMs != null && b.deadlineMs != null) {
    // The burn-rate denominator is floored, but even the final minutes have an exact order.
    const deadline = a.deadlineMs - b.deadlineMs;
    if (deadline) return { order: deadline, reason: "EDF" };
  }

  if (a.burnUrgency === null || b.burnUrgency === null) {
    const clock = Number(a.burnUrgency === null) - Number(b.burnUrgency === null);
    if (clock) return { order: clock, reason: "active deadline" };
  } else {
    const burn = a.isExpiring ? b.burnUrgency - a.burnUrgency : urgency(b) - urgency(a);
    if (burn) return { order: burn, reason: "burn urgency" };
    if (!a.isExpiring && purpose !== "route") {
      const nativeFirst = Number(b.baseFamily === "claude") - Number(a.baseFamily === "claude");
      if (nativeFirst) {
        return purpose === "design"
          ? { order: nativeFirst, reason: "design tie-break" }
          : { order: -nativeFirst, reason: "review tie-break" };
      }
    }
  }
  return { order: 0, reason: "configured order" };
}

export function poolTiming(pool: CandidateEvaluation, nowMs: number): string {
  if (pool.unactivated) return "awaiting first session";
  if (pool.deadlineMs == null || pool.burnUrgency === null) return "";
  const minutes = Math.max(1, Math.ceil((pool.deadlineMs - nowMs) / 60_000));
  const time = minutes < 60 ? `${minutes}m` : `${(minutes / 60).toFixed(1)}h`;
  return `reset in ${time} · ${urgency(pool).toFixed(1)}pp/h`;
}
