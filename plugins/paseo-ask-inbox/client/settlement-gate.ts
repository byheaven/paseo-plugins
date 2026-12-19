export type SettlementProbeOutcome = "open" | "replied" | "resolved" | "closed";

/**
 * Tracks check generations for a single active live-chat item so switching across
 * multiple items never drifts the gate ahead of the check counter, while a departure
 * still invalidates any in-flight pre-departure probe.
 */
export interface SettlementGate {
  resetForItem(): void;
  markDeparted(): void;
  beginCheck(): number;
  accepts(outcome: SettlementProbeOutcome, startedGen: number): boolean;
}

export function createSettlementGate(): SettlementGate {
  let checkSeq = 0;
  let requiredGen = 0;

  return {
    resetForItem() {
      requiredGen = checkSeq;
    },
    markDeparted() {
      requiredGen = checkSeq + 1;
    },
    beginCheck() {
      checkSeq += 1;
      return checkSeq;
    },
    accepts(outcome, startedGen) {
      if (outcome === "replied" || outcome === "resolved") {
        return true;
      }
      return startedGen >= requiredGen;
    },
  };
}
