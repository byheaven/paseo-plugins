import { isDisallowedLivingModelTarget } from "../shared/settings";
import type { Translate } from "./living-impact";

interface LivingModelOption {
  value: string;
  label: string;
  description?: string | null;
}

/**
 * What the Living model select offers. The host already filters its list; the policy runs here again so an
 * older host never puts the Design route or an Opus model in front of the user. A saved choice that has
 * gone missing stays listed, otherwise the select would show nothing.
 */
export function livingModelChoices(
  options: readonly LivingModelOption[],
  current: string,
  t: Translate,
): { value: string; label: string }[] {
  const choices = [
    { value: "auto", label: t("settingsLivingModelAuto") },
    ...options
      .filter((option) => !isDisallowedLivingModelTarget(option))
      .map((option) => ({ value: option.value, label: option.label })),
  ];
  if (!choices.some((choice) => choice.value === current)) {
    choices.push({ value: current, label: t("settingsLivingModelMissing", { model: current }) });
  }
  return choices;
}
