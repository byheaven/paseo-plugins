import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import type { DesignVersionSource } from "../shared/home-aggregate";
import type { DesignTarget } from "./canvas-api";
import { getCrossHostHomeState, homeDesignAt } from "./cross-host-home-store";
import { DesignVersions } from "./design-versions";
import { openDesignOnHost } from "./host-bridge";
import type { Translate } from "./web/canvas";

export interface DesignOnCanvas {
  slug: string;
  designId: string | null;
  title: string;
}

/** This computer's copy first, then the ones other computers reported for the same design. */
function sourcesOf(host: { id: string; label: string }, target: DesignTarget, design: DesignOnCanvas): DesignVersionSource[] {
  const here: DesignVersionSource = { serverId: host.id, hostLabel: host.label, design: { ...target, slug: design.slug } };
  // An imported copy keeps the design's id in another project, so an id only counts when one card has it.
  const sameId = design.designId
    ? (getCrossHostHomeState().home?.projects ?? []).flatMap(({ designs }) => designs).filter(({ designId }) => designId === design.designId)
    : [];
  const known =
    (target.storageKey ? homeDesignAt(host.id, target.storageKey, design.slug) : undefined) ??
    (sameId.length === 1 ? sameId[0] : undefined);
  return [here, ...(known?.versionSources ?? []).filter(({ serverId }) => serverId !== host.id)];
}

/** The older versions of the design on the canvas, shown over it. */
export function DesignHistory({
  design,
  host,
  target,
  colors,
  locale,
  t,
  navigation,
  compact,
  onClose,
  onRestored,
}: {
  design: DesignOnCanvas | null;
  host: PluginScreenProps["host"];
  target: DesignTarget;
  colors: PluginScreenProps["theme"]["colors"];
  locale: string;
  t: Translate;
  navigation: PluginScreenProps["navigation"];
  compact: boolean;
  onClose: () => void;
  onRestored: () => void;
}) {
  const toast = useToast();
  const fail = (error: unknown) =>
    toast.error(t("error", { error: error instanceof Error ? error.message : String(error) }));
  const sources = useMemo(() => (design ? sourcesOf(host, target, design) : []), [design, host, target]);
  return (
    <Modal open={design !== null} onOpenChange={(open) => !open && onClose()} title={t("versions")}>
      <Modal.Content>
        {design ? (
          <DesignVersions
            sources={sources}
            currentDigest={null}
            colors={colors}
            locale={locale}
            labels={{
              empty: t("versionsEmpty"),
              current: t("versionCurrent"),
              sync: t("versionSync"),
              restore: t("versionRestore"),
              missing: (hosts) => t("versionsMissing", { hosts }),
            }}
            onRestored={(source) => {
              onClose();
              toast.show(t("versionRestored", { title: design.title }), { variant: "success" });
              if (source.serverId === host.id) {
                onRestored();
                return;
              }
              // Another computer had that version, and now has the design's current one.
              const { slug, storageKey = null, workspaceId = null } = source.design;
              openDesignOnHost(source.serverId, {
                navigation,
                source: "local",
                workspaceId,
                storageKey,
                slug,
                compact,
              }).catch(fail);
            }}
            onError={fail}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
