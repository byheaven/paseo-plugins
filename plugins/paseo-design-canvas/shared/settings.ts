import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const storageModeSchema = z.enum(["external", "workspace"]);
export type StorageMode = z.infer<typeof storageModeSchema>;

export const panelPlacementSchema = z.enum(["explorer", "beside", "workspace"]);
export type PanelPlacement = z.infer<typeof panelPlacementSchema>;

export const designCanvasSettingsSchema = z.object({
  storageMode: storageModeSchema.default("external"),
  externalRoot: z.string().trim().max(512).default(""),
  defaultPlacement: panelPlacementSchema.default("explorer"),
  pngScale: z.union([z.literal(1), z.literal(2)]).default(2),
});

export type DesignCanvasConfig = z.output<typeof designCanvasSettingsSchema>;

export const designCanvasSettings = defineSettings({
  id: "design-canvas",
  scope: "host",
  version: 1,
  schema: designCanvasSettingsSchema,
});

export const DEFAULT_DESIGN_CANVAS_CONFIG: DesignCanvasConfig = designCanvasSettingsSchema.parse({});

export function parseDesignCanvasConfig(raw: unknown): DesignCanvasConfig {
  const parsed = designCanvasSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_DESIGN_CANVAS_CONFIG;
}
