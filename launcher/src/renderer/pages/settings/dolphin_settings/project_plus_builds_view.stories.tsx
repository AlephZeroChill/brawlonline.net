import type { ProjectPlusBuildsState } from "@dolphin/types";
import React from "react";

import type { ProjectPlusBuildsViewProps } from "./project_plus_builds_view";
import { ProjectPlusBuildsView } from "./project_plus_builds_view";

export default {
  title: "pages/Settings/ProjectPlusBuilds",
  argTypes: {},
};

const own: ProjectPlusBuildsState = { release: "v3.2.1", ownSize: 2_097_152_000, active: null, builds: [] };
const two: ProjectPlusBuildsState = {
  ...own,
  active: "0123456789ab",
  builds: [
    {
      id: "0123456789ab",
      name: "Winter Arcadian 2026",
      size: 3_420_979_200,
      sourceKind: "folder",
      bootsThrough: "offline",
      olderRelease: null,
    },
    {
      id: "ba9876543210",
      name: "Regional build v2.2",
      size: 2_306_867_200,
      sourceKind: "image",
      bootsThrough: "netplay",
      olderRelease: null,
    },
  ],
};

const Story = (props: Partial<ProjectPlusBuildsViewProps> & { initial: ProjectPlusBuildsState }) => {
  const { initial, ...rest } = props;
  const [state, setState] = React.useState(initial);
  const [error, setError] = React.useState(rest.error ?? null);
  return (
    <div style={{ maxWidth: 760, padding: 24 }}>
      <ProjectPlusBuildsView
        state={state}
        importing={null}
        disabledReason=""
        onSelect={(active) => setState({ ...state, active })}
        onAddFolder={() => undefined}
        onAddFile={() => undefined}
        onCancelImport={() => undefined}
        onRename={(id, name) =>
          setState({ ...state, builds: state.builds.map((b) => (b.id === id ? { ...b, name } : b)) })
        }
        onRemove={(id) =>
          setState({
            ...state,
            active: state.active === id ? null : state.active,
            builds: state.builds.filter((b) => b.id !== id),
          })
        }
        {...rest}
        error={error}
        onDismissError={() => setError(null)}
      />
    </div>
  );
};

/** A new install: the launcher's own Project+ and nothing else. */
export const OnlyOwn = () => <Story initial={own} />;

/** Two custom builds, the first active: it has no netplay codes. Pick, rename and remove work here. */
export const TwoBuilds = () => <Story initial={two} />;

/** A folder being made into an SD card. */
export const Importing = () => (
  <Story
    initial={two}
    importing={{ name: "Summer Open build", phase: "write", current: 1_288_490_188, total: 3_006_477_107 }}
  />
);

/** The first moments of an import: the source is looked at. */
export const ImportingScan = () => (
  <Story initial={own} importing={{ name: "Summer Open build.zip", phase: "scan", current: 0, total: 0 }} />
);

/** A build of an older Project+ was picked. */
export const Refused = () => (
  <Story
    initial={own}
    error="This build is made for Project+ v3.1. Brawl Online plays Project+ v3.2.1: a build of another version desyncs against everyone else. Ask the build's makers for one based on v3.2.1."
  />
);

/** A game is open: nothing can be switched or removed (hover for why). */
export const GameOpen = () => (
  <Story initial={two} disabledReason="Close the game and any replay to change the build" />
);

/** A build whose card is on an older Project+ (its card changed after it was added). */
export const OlderRelease = () => (
  <Story
    initial={{
      ...two,
      active: null,
      builds: [{ ...two.builds[1], bootsThrough: "netplay", olderRelease: "v3.1" }],
    }}
  />
);
