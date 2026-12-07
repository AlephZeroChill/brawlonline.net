// Settings > Dolphin > "Project+ build": the launcher's own Project+ and the custom builds the
// player added (dolphin/install/custom_builds.ts), which one Play starts, add and remove.
import type { ProjectPlusBuildsState } from "@dolphin/types";
import { DolphinEventType } from "@dolphin/types";
import React from "react";

import { useDolphinStore } from "@/lib/dolphin/use_dolphin_store";
import { useToasts } from "@/lib/hooks/use_toasts";
import { useServices } from "@/services";

import { DolphinSettingsMessages as Messages } from "./dolphin_settings.messages";
import type { BuildImportView } from "./project_plus_builds_view";
import { ProjectPlusBuildsView } from "./project_plus_builds_view";

/** The last part of a path, whichever way its slashes go. */
const baseName = (p: string) =>
  p
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() ?? p;

export const ProjectPlusBuilds = () => {
  const { dolphinService } = useServices();
  const { showError } = useToasts();
  const dolphinOpen = useDolphinStore((store) => store.netplayOpened || store.playbackOpened);
  const [state, setState] = React.useState<ProjectPlusBuildsState | null>(null);
  const [importing, setImporting] = React.useState<BuildImportView | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const refresh = React.useCallback(async () => {
    try {
      setState(await dolphinService.getProjectPlusBuilds());
    } catch (err) {
      showError(err);
    }
  }, [dolphinService, showError]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const importName = importing?.name;
  React.useEffect(() => {
    if (importName === undefined) {
      return;
    }
    return window.electron.dolphin.onEvent(DolphinEventType.PPLUS_BUILD_IMPORT_PROGRESS, (e) => {
      setImporting((now) => (now ? { ...now, phase: e.phase, current: e.current, total: e.total } : now));
    });
  }, [importName]);

  /** A change the main process may refuse (a game is open): its reason is shown, and the list read again. */
  const change = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (err) {
      showError(err);
    }
    await refresh();
  };

  const add = async (kind: "folder" | "file") => {
    const picked = await window.electron.common.showOpenDialog(
      kind === "folder"
        ? { title: Messages.addBuildFolderTitle(), properties: ["openDirectory"] }
        : {
            title: Messages.addBuildFileTitle(),
            properties: ["openFile"],
            filters: [
              { name: Messages.addBuildFileFilter(), extensions: ["zip", "raw", "img", "bin"] },
              { name: "*", extensions: ["*"] },
            ],
          },
    );
    const source = picked.canceled ? undefined : picked.filePaths[0];
    if (!source) {
      return;
    }
    setError(null);
    setImporting({ name: baseName(source), phase: "scan", current: 0, total: 0 });
    try {
      const result = await dolphinService.addProjectPlusBuild(source);
      // (A cancelled import needs no words: the player did it.)
      if (!result.ok && result.code !== "cancelled") {
        setError(result.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(null);
      await refresh();
    }
  };

  return (
    <ProjectPlusBuildsView
      state={state}
      importing={importing}
      error={error}
      disabledReason={dolphinOpen ? Messages.closeGameToChangeBuild() : ""}
      onSelect={(id) => void change(() => dolphinService.setActiveProjectPlusBuild(id))}
      onAddFolder={() => void add("folder")}
      onAddFile={() => void add("file")}
      onCancelImport={() => void dolphinService.cancelProjectPlusBuildImport()}
      onRename={(id, name) => void change(() => dolphinService.renameProjectPlusBuild(id, name))}
      onRemove={(id) => void change(() => dolphinService.removeProjectPlusBuild(id))}
      onDismissError={() => setError(null)}
    />
  );
};
