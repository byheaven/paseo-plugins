import { z } from "zod";
import type { ProviderBaseFamily } from "./provider-family";

export const providerStatusFamilySchema = z.enum(["codex", "claude", "google"]);
export type ProviderStatusFamily = z.output<typeof providerStatusFamilySchema>;

export const providerStatusSeveritySchema = z.enum([
  "operational",
  "minor",
  "major",
  "critical",
]);
export type ProviderStatusSeverity = z.output<typeof providerStatusSeveritySchema>;

export const providerServiceStatusSchema = z.object({
  family: providerStatusFamilySchema,
  severity: providerStatusSeveritySchema,
  affectedComponents: z.array(z.string()).default([]),
  summary: z.string().nullable().default(null),
  observedAt: z.string(),
  sourceUrl: z.string(),
});
export type ProviderServiceStatus = z.output<typeof providerServiceStatusSchema>;

export const DEFAULT_STATUS_STALE_MS = 15 * 60_000;

export const OPENAI_STATUS_PROXY_URL = "https://status.openai.com/proxy/status.openai.com";
export const ANTHROPIC_STATUS_COMPONENTS_URL = "https://status.claude.com/api/v2/components.json";
export const GOOGLE_WORKSPACE_INCIDENTS_URL =
  "https://www.google.com/appsstatus/dashboard/incidents.json";
export const GOOGLE_GEMINI_PRODUCT_ID = "npdyhgECDJ6tB66MxXyo";

const SEVERITY_RANK: Record<ProviderStatusSeverity, number> = {
  operational: 0,
  minor: 1,
  major: 2,
  critical: 3,
};

export function maxProviderStatusSeverity(
  a: ProviderStatusSeverity,
  b: ProviderStatusSeverity,
): ProviderStatusSeverity {
  return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}

export function isMajorOutageSeverity(severity: ProviderStatusSeverity | null | undefined): boolean {
  return severity === "major" || severity === "critical";
}

export function isStatusFreshAt(
  status: Pick<ProviderServiceStatus, "observedAt"> | null | undefined,
  nowMs: number,
  staleMs = DEFAULT_STATUS_STALE_MS,
): boolean {
  if (!status?.observedAt) return false;
  const observedMs = Date.parse(status.observedAt);
  if (!Number.isFinite(observedMs)) return false;
  const ageMs = nowMs - observedMs;
  return ageMs >= -60_000 && ageMs <= staleMs;
}

export function mapBaseFamilyToStatusFamily(
  baseFamily: ProviderBaseFamily,
  providerId?: string,
  modelId?: string,
): ProviderStatusFamily | null {
  if (baseFamily === "codex") return "codex";
  if (baseFamily === "claude") return "claude";
  if (baseFamily === "better-paseo-antigravity") return "google";
  if (baseFamily === "omp") {
    const lowerModel = (modelId ?? "").trim().toLowerCase();
    if (!lowerModel || lowerModel.startsWith("google-ai-ultra/") || lowerModel.startsWith("google/")) {
      return "google";
    }
    return null;
  }
  const lowerProv = (providerId ?? "").trim().toLowerCase();
  if (lowerProv === "antigravity" || lowerProv.startsWith("antigravity-")) return "google";
  return null;
}

export function lookupFreshProviderStatus(
  statuses: Readonly<Partial<Record<ProviderStatusFamily, ProviderServiceStatus>>> | null | undefined,
  baseFamily: ProviderBaseFamily,
  nowMs: number,
  options?: { providerId?: string; modelId?: string; staleMs?: number },
): ProviderServiceStatus | null {
  if (!statuses) return null;
  const key = mapBaseFamilyToStatusFamily(baseFamily, options?.providerId, options?.modelId);
  if (!key) return null;
  const entry = statuses[key];
  if (!entry) return null;
  return isStatusFreshAt(entry, nowMs, options?.staleMs) ? entry : null;
}

export function providerStatusFamilyLabel(family: ProviderStatusFamily): string {
  switch (family) {
    case "codex":
      return "OpenAI / Codex";
    case "claude":
      return "Anthropic / Claude";
    case "google":
      return "Google / Gemini";
  }
}

export function providerStatusSeverityLabel(severity: ProviderStatusSeverity): string {
  switch (severity) {
    case "operational":
      return "正常";
    case "minor":
      return "轻微降级";
    case "major":
      return "重大故障";
    case "critical":
      return "严重中断";
  }
}

function mapIncidentIoComponentStatus(raw: unknown): ProviderStatusSeverity | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "operational") return "operational";
  if (norm === "degraded_performance" || norm === "partial_outage" || norm === "under_maintenance") {
    return "minor";
  }
  if (norm === "full_outage" || norm === "major_outage") return "major";
  if (norm === "critical") return "critical";
  return null;
}

function mapStatuspageComponentStatus(raw: unknown): ProviderStatusSeverity | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "operational") return "operational";
  if (norm === "degraded_performance" || norm === "partial_outage" || norm === "under_maintenance") {
    return "minor";
  }
  if (norm === "major_outage") return "major";
  return null;
}

const OPENAI_CORE_API_COMPONENTS = new Set([
  "responses",
  "chat completions",
  "agents",
  "login",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parses OpenAI's incident.io native proxy payload (`https://status.openai.com/proxy/status.openai.com`),
 * scoped strictly to the `Codex` group (all components) and core inference components inside the
 * `APIs` group (`Responses`, `Chat Completions`, `Agents`, `Login`). Ignores `ChatGPT` (even
 * `Codex in ChatGPT Desktop`), `FedRAMP`, `Ads Platform`, `Audio`, `Images`, etc.
 * Returns null on unrecognized schema so malformed responses never cause false demotions.
 */
export function parseOpenAiIncidentIoStatus(
  raw: unknown,
  observedAtIso: string,
): ProviderServiceStatus | null {
  if (!isRecord(raw) || !isRecord(raw.summary)) return null;
  const summary = raw.summary;
  if (!isRecord(summary.structure) || !Array.isArray(summary.structure.items)) return null;

  const trackedIds = new Map<string, string>();
  for (const item of summary.structure.items) {
    if (!isRecord(item) || !isRecord(item.group)) continue;
    const group = item.group;
    const groupName = typeof group.name === "string" ? group.name.trim() : "";
    const groupLower = groupName.toLowerCase();
    if (groupLower !== "codex" && groupLower !== "apis") continue;
    const components = Array.isArray(group.components) ? group.components : [];
    for (const comp of components) {
      if (!isRecord(comp)) continue;
      const compId = typeof comp.component_id === "string" ? comp.component_id.trim() : "";
      const compName = typeof comp.name === "string" ? comp.name.trim() : "";
      if (!compId || !compName) continue;
      if (groupLower === "codex") {
        trackedIds.set(compId, compName);
      } else if (OPENAI_CORE_API_COMPONENTS.has(compName.toLowerCase())) {
        trackedIds.set(compId, `APIs · ${compName}`);
      }
    }
  }

  // Require at least one recognized Codex/APIs component so an upstream schema shift fails silent.
  if (trackedIds.size === 0) return null;

  const affectedRaw = summary.affected_components;
  if (affectedRaw !== undefined && !Array.isArray(affectedRaw)) return null;

  let severity: ProviderStatusSeverity = "operational";
  const affectedNames: string[] = [];
  for (const entry of affectedRaw ?? []) {
    if (!isRecord(entry)) return null;
    const compId = typeof entry.component_id === "string" ? entry.component_id.trim() : "";
    const label = trackedIds.get(compId);
    if (!label) continue;
    const mapped = mapIncidentIoComponentStatus(entry.status);
    if (mapped === null) return null;
    if (mapped === "operational") continue;
    severity = maxProviderStatusSeverity(severity, mapped);
    if (!affectedNames.includes(label)) affectedNames.push(label);
  }

  const incidentTitles: string[] = [];
  if (Array.isArray(summary.ongoing_incidents)) {
    for (const inc of summary.ongoing_incidents) {
      if (!isRecord(inc)) continue;
      const incAffected = Array.isArray(inc.affected_components) ? inc.affected_components : [];
      const matchesTracked = incAffected.some((ac) => {
        if (!isRecord(ac)) return false;
        const cid = typeof ac.component_id === "string" ? ac.component_id.trim() : "";
        return trackedIds.has(cid);
      });
      if (matchesTracked && typeof inc.name === "string" && inc.name.trim()) {
        incidentTitles.push(inc.name.trim().slice(0, 140));
      }
    }
  }

  return {
    family: "codex",
    severity,
    affectedComponents: affectedNames,
    summary:
      incidentTitles[0] ??
      (affectedNames.length > 0 ? `${affectedNames.join("、")}状态异常` : null),
    observedAt: observedAtIso,
    sourceUrl: "https://status.openai.com",
  };
}

/**
 * Parses Anthropic's statuspage.io components feed (`https://status.claude.com/api/v2/components.json`),
 * scoped strictly to `Claude Code` and `Claude API` (`api.anthropic.com`). Excludes consumer
 * `claude.ai`, AWS Bedrock, Microsoft Foundry, Google Cloud, Cowork, Console, and Government.
 */
export function parseAnthropicComponentsStatus(
  raw: unknown,
  observedAtIso: string,
): ProviderServiceStatus | null {
  if (!isRecord(raw) || !Array.isArray(raw.components)) return null;

  let matchedCount = 0;
  let severity: ProviderStatusSeverity = "operational";
  const affectedNames: string[] = [];

  for (const comp of raw.components) {
    if (!isRecord(comp)) continue;
    const name = typeof comp.name === "string" ? comp.name.trim() : "";
    const lower = name.toLowerCase();
    const isClaudeCode = lower === "claude code";
    const isClaudeApi = lower === "claude api" || lower.startsWith("claude api (");
    if (!isClaudeCode && !isClaudeApi) continue;

    matchedCount += 1;
    const mapped = mapStatuspageComponentStatus(comp.status);
    if (mapped === null) return null;
    if (mapped === "operational") continue;
    severity = maxProviderStatusSeverity(severity, mapped);
    const shortLabel = isClaudeCode ? "Claude Code" : "Claude API";
    if (!affectedNames.includes(shortLabel)) affectedNames.push(shortLabel);
  }

  if (matchedCount === 0) return null;

  return {
    family: "claude",
    severity,
    affectedComponents: affectedNames,
    summary: affectedNames.length > 0 ? `${affectedNames.join("、")}状态异常` : null,
    observedAt: observedAtIso,
    sourceUrl: "https://status.claude.com",
  };
}

function mapGoogleWorkspaceSeverity(
  statusImpact: unknown,
  severityField: unknown,
): ProviderStatusSeverity | null {
  const impact = typeof statusImpact === "string" ? statusImpact.trim().toUpperCase() : "";
  const sev = typeof severityField === "string" ? severityField.trim().toLowerCase() : "";

  if (impact === "SERVICE_OUTAGE" || sev === "high") return "major";
  if (
    impact === "SERVICE_DISRUPTION" ||
    impact === "SERVICE_INFORMATION" ||
    sev === "medium" ||
    sev === "low"
  ) {
    return "minor";
  }
  return null;
}

function cleanGoogleIncidentSummary(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const firstLine = raw
    .replace(/\*\*/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^summary:?$/i.test(line));
  if (!firstLine) return null;
  return firstLine.replace(/^summary:\s*/i, "").slice(0, 140);
}

/**
 * Parses Google Workspace Status Dashboard incidents feed (`incidents.json`), filtering strictly to
 * ongoing (`!end`) incidents targeting the Gemini product ID (`npdyhgECDJ6tB66MxXyo`).
 */
export function parseGoogleWorkspaceIncidentsStatus(
  raw: unknown,
  observedAtIso: string,
  productId = GOOGLE_GEMINI_PRODUCT_ID,
): ProviderServiceStatus | null {
  if (!Array.isArray(raw)) return null;

  let severity: ProviderStatusSeverity = "operational";
  let summary: string | null = null;
  const affectedNames: string[] = [];

  for (const incident of raw) {
    if (
      !isRecord(incident) ||
      typeof incident.id !== "string" ||
      !incident.id.trim() ||
      !Array.isArray(incident.affected_products)
    ) {
      return null;
    }
    // Completed incidents carry a non-empty `end` timestamp.
    if (typeof incident.end === "string" && incident.end.trim().length > 0) continue;

    const productList = Array.isArray(incident.currently_affected_products)
      ? incident.currently_affected_products
      : incident.affected_products;
    const matchedProduct = productList.find(
      (prod) => isRecord(prod) && typeof prod.id === "string" && prod.id.trim() === productId,
    );
    if (!matchedProduct) continue;

    const mapped = mapGoogleWorkspaceSeverity(incident.status_impact, incident.severity);
    if (mapped === null) return null;
    if (mapped === "operational") continue;

    if (SEVERITY_RANK[mapped] > SEVERITY_RANK[severity] || summary === null) {
      const updateText = isRecord(incident.most_recent_update)
        ? incident.most_recent_update.text
        : undefined;
      summary =
        cleanGoogleIncidentSummary(updateText) ??
        cleanGoogleIncidentSummary(incident.external_desc) ??
        "Gemini 官方服务状态异常";
    }
    severity = maxProviderStatusSeverity(severity, mapped);
    const title =
      isRecord(matchedProduct) && typeof matchedProduct.title === "string" && matchedProduct.title.trim()
        ? matchedProduct.title.trim()
        : "Gemini";
    if (!affectedNames.includes(title)) affectedNames.push(title);
  }

  return {
    family: "google",
    severity,
    affectedComponents: affectedNames,
    summary,
    observedAt: observedAtIso,
    sourceUrl: `https://www.google.com/appsstatus/dashboard/products/${productId}/history`,
  };
}
