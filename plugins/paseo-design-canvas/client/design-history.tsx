import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import type { DesignVersionSource } from "../shared/home-aggregate";
import type { DesignTarget } from "./canvas-api";
import { getCrossHostHomeState } from "./cross-host-home-store";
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
  const known = (getCrossHostHomeState().home?.projects ?? [])
    .flatMap(({ designs }) => designs)
    .find(({ designId, slug, versionSources }) =>
      design.designId
        ? designId === design.designId
        : slug === design.slug &&
          versionSources.some(({ serverId, design: at }) => serverId === host.id && at.storageKey === target.storageKey),
    );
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
