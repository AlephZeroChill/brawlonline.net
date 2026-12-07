// Settings > Dolphin > "Project+ build" (project_plus_builds.tsx), the view only: no services or
// store reads at import, so stories and tests can show every state.
import { pplusReleaseLabel } from "@common/pplus_releases";
import type { ProjectPlusBuildInfo, ProjectPlusBuildsState } from "@dolphin/types";
import { css } from "@emotion/react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";
import Radio from "@mui/material/Radio";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import React from "react";

import { ConfirmationModal } from "@/components/confirmation_modal/confirmation_modal";
import { humanReadableBytes } from "@/lib/utils";

import { SettingItem } from "../setting_item_section";
import { DolphinSettingsMessages as Messages } from "./dolphin_settings.messages";

export type BuildImportView = {
  /** What is being added, as the player picked it (a folder's or a file's name). */
  name: string;
  phase: "scan" | "write";
  current: number;
  total: number;
};

export type ProjectPlusBuildsViewProps = {
  /** Null until the list is read. */
  state: ProjectPlusBuildsState | null;
  importing: BuildImportView | null;
  /** Why the last build was not added, in full. */
  error: string | null;
  /** Why nothing can be switched or removed now ("" when it can): a game or a replay is open. */
  disabledReason: string;
  onSelect: (id: string | null) => void;
  onAddFolder: () => void;
  onAddFile: () => void;
  onCancelImport: () => void;
  onRename: (id: string, name: string) => void;
  onRemove: (id: string) => void;
  onDismissError: () => void;
};

const row = css`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 14px 4px 4px;
  margin-bottom: 8px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.25);
  min-height: 50px;
`;

const note = css`
  font-size: 13px;
  opacity: 0.6;
`;

const buildStatus = (build: ProjectPlusBuildInfo, release: string): string | null =>
  build.olderRelease
    ? Messages.buildOlderRelease(pplusReleaseLabel(release), pplusReleaseLabel(build.olderRelease))
    : build.bootsThrough === "offline"
    ? Messages.buildOfflineLauncher()
    : null;

export const ProjectPlusBuildsView = ({
  state,
  importing,
  error,
  disabledReason,
  onSelect,
  onAddFolder,
  onAddFile,
  onCancelImport,
  onRename,
  onRemove,
  onDismissError,
}: ProjectPlusBuildsViewProps) => {
  const [renaming, setRenaming] = React.useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = React.useState<ProjectPlusBuildInfo | null>(null);
  const locked = disabledReason !== "";
  const busy = importing !== null;

  const finishRename = (save: boolean) => {
    if (save && renaming && renaming.name.trim() !== "") {
      onRename(renaming.id, renaming.name.trim());
    }
    setRenaming(null);
  };

  return (
    <SettingItem name={Messages.projectPlusBuild()} description={Messages.projectPlusBuildDescription()}>
      {state && (
        <div role="radiogroup" aria-label={Messages.projectPlusBuild()}>
          <Tooltip title={disabledReason} placement="bottom-start">
            <div css={row}>
              <Radio
                checked={state.active === null}
                disabled={locked || busy}
                onChange={() => onSelect(null)}
                inputProps={{ "aria-label": Messages.ownBuild(pplusReleaseLabel(state.release)) }}
              />
              <div
                css={css`
                  flex: 1;
                  min-width: 0;
                `}
              >
                <div
                  css={css`
                    font-weight: 600;
                  `}
                >
                  {Messages.ownBuild(pplusReleaseLabel(state.release))}
                </div>
                <div css={note}>
                  {Messages.ownBuildNote()}
                  {state.ownSize != null && ` · ${humanReadableBytes(state.ownSize)}`}
                </div>
              </div>
            </div>
          </Tooltip>
          {state.builds.map((build) => {
            const status = buildStatus(build, state.release);
            const editing = renaming?.id === build.id;
            return (
              <Tooltip key={build.id} title={disabledReason} placement="bottom-start">
                <div css={row} data-testid={`build-${build.id}`}>
                  <Radio
                    checked={state.active === build.id}
                    disabled={locked || busy || build.olderRelease !== null}
                    onChange={() => onSelect(build.id)}
                    inputProps={{ "aria-label": build.name }}
                  />
                  <div
                    css={css`
                      flex: 1;
                      min-width: 0;
                    `}
                  >
                    {editing ? (
                      <TextField
                        size="small"
                        variant="standard"
                        fullWidth={true}
                        autoFocus={true}
                        value={renaming.name}
                        inputProps={{ "aria-label": Messages.buildName(), maxLength: 60 }}
                        onChange={(e) => setRenaming({ id: build.id, name: e.target.value })}
                        onBlur={() => finishRename(true)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            finishRename(true);
                          } else if (e.key === "Escape") {
                            finishRename(false);
                          }
                        }}
                      />
                    ) : (
                      <div
                        css={css`
                          font-weight: 600;
                          overflow: hidden;
                          text-overflow: ellipsis;
                          white-space: nowrap;
                        `}
                      >
                        {build.name}
                      </div>
                    )}
                    <div css={note}>
                      {humanReadableBytes(build.size)}
                      {status &&
                        (build.olderRelease ? (
                          // (MUI's own colour: the view also renders without the app's theme, in tests.)
                          <Typography component="span" color="error" fontSize="inherit">
                            {` · ${status}`}
                          </Typography>
                        ) : (
                          ` · ${status}`
                        ))}
                    </div>
                  </div>
                  {!editing && (
                    <Button
                      variant="outlined"
                      size="small"
                      disabled={busy}
                      onClick={() => setRenaming({ id: build.id, name: build.name })}
                    >
                      {Messages.renameBuild()}
                    </Button>
                  )}
                  <Button
                    variant="outlined"
                    size="small"
                    color="secondary"
                    disabled={locked || busy}
                    onClick={() => setRemoving(build)}
                  >
                    {Messages.removeBuild()}
                  </Button>
                </div>
              </Tooltip>
            );
          })}
        </div>
      )}
      {importing && (
        <div
          data-testid="build-import"
          css={css`
            ${row};
            padding: 10px 14px;
            flex-wrap: wrap;
          `}
        >
          <div
            css={css`
              flex: 1;
              min-width: 0;
            `}
          >
            <div
              css={css`
                font-weight: 600;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
              `}
            >
              {Messages.addingBuild(importing.name)}
            </div>
            <div css={note}>
              {importing.phase === "write" && importing.total > 0
                ? Messages.addingBuildWrite(humanReadableBytes(importing.current), humanReadableBytes(importing.total))
                : Messages.addingBuildScan()}
            </div>
          </div>
          <Button variant="outlined" size="small" color="secondary" onClick={onCancelImport}>
            {Messages.cancelAddingBuild()}
          </Button>
          <LinearProgress
            css={css`
              flex-basis: 100%;
              margin-top: 4px;
            `}
            variant={importing.phase === "write" && importing.total > 0 ? "determinate" : "indeterminate"}
            value={importing.total > 0 ? Math.min(100, (importing.current / importing.total) * 100) : 0}
          />
        </div>
      )}
      {error && (
        <Alert
          severity="error"
          onClose={onDismissError}
          closeText={Messages.dismissBuildError()}
          css={css`
            margin-bottom: 8px;
          `}
        >
          {error}
        </Alert>
      )}
      <div
        css={css`
          display: flex;
          flex-wrap: wrap;
          gap: 10px;
          margin-top: 4px;
        `}
      >
        <Button variant="contained" color="primary" disabled={busy || !state} onClick={onAddFolder}>
          {Messages.addBuildFolder()}
        </Button>
        <Button variant="outlined" color="primary" disabled={busy || !state} onClick={onAddFile}>
          {Messages.addBuildFile()}
        </Button>
      </div>
      <ConfirmationModal
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onSubmit={() => removing && onRemove(removing.id)}
        title={Messages.removeBuildTitle(removing?.name ?? "")}
        confirmText={Messages.removeBuild()}
      >
        {Messages.removeBuildText()}
      </ConfirmationModal>
    </SettingItem>
  );
};
