import type { ProjectPlusBuildsState } from "@dolphin/types";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DolphinSettingsMessages as Messages } from "./dolphin_settings.messages";
import type { ProjectPlusBuildsViewProps } from "./project_plus_builds_view";
import { ProjectPlusBuildsView } from "./project_plus_builds_view";

const own: ProjectPlusBuildsState = { release: "v3.2.1", ownSize: 2_097_152_000, active: null, builds: [] };
const two: ProjectPlusBuildsState = {
  ...own,
  active: "0123456789ab",
  builds: [
    {
      id: "0123456789ab",
      name: "Winter Arcadian",
      size: 3_420_979_200,
      sourceKind: "folder",
      bootsThrough: "offline",
      olderRelease: null,
    },
    {
      id: "ba9876543210",
      name: "Regional v2.2",
      size: 2_306_867_200,
      sourceKind: "image",
      bootsThrough: "netplay",
      olderRelease: null,
    },
  ],
};

// (Messages with arguments are filled in by the build's loader, not in tests: both sides go through Messages.)
const OWN = Messages.ownBuild("v3.2.1");

const view = (props: Partial<ProjectPlusBuildsViewProps> = {}) => {
  const handlers = {
    onSelect: vi.fn(),
    onAddFolder: vi.fn(),
    onAddFile: vi.fn(),
    onCancelImport: vi.fn(),
    onRename: vi.fn(),
    onRemove: vi.fn(),
    onDismissError: vi.fn(),
  };
  const utils = render(
    <ProjectPlusBuildsView state={two} importing={null} error={null} disabledReason="" {...handlers} {...props} />,
  );
  return { ...utils, ...handlers };
};

describe("ProjectPlusBuildsView", () => {
  afterEach(cleanup);

  it("shows only the launcher's own Project+, active and without a Remove, on a new install", () => {
    const { getByText, getByRole, queryByText, getAllByRole } = view({ state: own });
    expect(getByText(OWN)).toBeTruthy();
    expect(getByText("Brawl Online's own · 2.0 GB")).toBeTruthy();
    expect(getAllByRole("radio")).toHaveLength(1);
    expect((getByRole("radio", { name: OWN }) as HTMLInputElement).checked).toBe(true);
    expect(queryByText("Remove")).toBeNull();
    expect(getByText(/Online it plays everyone/)).toBeTruthy();
  });

  it("lists the custom builds with their size and status, one of them active", () => {
    const { getByRole, getByTestId } = view();
    expect((getByRole("radio", { name: "Winter Arcadian" }) as HTMLInputElement).checked).toBe(true);
    expect((getByRole("radio", { name: OWN }) as HTMLInputElement).checked).toBe(false);
    expect(getByTestId("build-0123456789ab").textContent).toContain(
      "3.2 GB · No netplay codes: starts through the Offline Launcher",
    );
    // With netplay codes there is nothing to say but the size.
    expect(within(getByTestId("build-ba9876543210")).getByText("2.1 GB")).toBeTruthy();
  });

  it("picks a build, and the launcher's own again", () => {
    const { getByRole, onSelect } = view();
    fireEvent.click(getByRole("radio", { name: "Regional v2.2" }));
    expect(onSelect).toHaveBeenLastCalledWith("ba9876543210");
    fireEvent.click(getByRole("radio", { name: OWN }));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("removes a build only after a confirmation", () => {
    const { getByTestId, getByRole, onRemove } = view();
    fireEvent.click(within(getByTestId("build-ba9876543210")).getByText("Remove"));
    expect(onRemove).not.toHaveBeenCalled();
    const dialog = getByRole("dialog");
    expect(within(dialog).getByText(Messages.removeBuildTitle("Regional v2.2"))).toBeTruthy();
    expect(within(dialog).getByText(/you added it from is not touched/)).toBeTruthy();
    fireEvent.click(within(dialog).getByText("Remove"));
    expect(onRemove).toHaveBeenCalledWith("ba9876543210");
  });

  it("renames a build with Enter, and not with Escape or an empty name", () => {
    const { getByTestId, getByLabelText, queryByLabelText, onRename } = view();
    const row = within(getByTestId("build-0123456789ab"));
    fireEvent.click(row.getByText("Rename"));
    fireEvent.change(getByLabelText("Build name"), { target: { value: "  Summer Open " } });
    fireEvent.keyDown(getByLabelText("Build name"), { key: "Enter" });
    expect(onRename).toHaveBeenCalledWith("0123456789ab", "Summer Open");
    expect(queryByLabelText("Build name")).toBeNull();

    fireEvent.click(row.getByText("Rename"));
    fireEvent.change(getByLabelText("Build name"), { target: { value: "Other" } });
    fireEvent.keyDown(getByLabelText("Build name"), { key: "Escape" });
    fireEvent.click(row.getByText("Rename"));
    fireEvent.change(getByLabelText("Build name"), { target: { value: "   " } });
    fireEvent.keyDown(getByLabelText("Build name"), { key: "Enter" });
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it("adds from a folder or from a file", () => {
    const { getByText, onAddFolder, onAddFile } = view({ state: own });
    fireEvent.click(getByText("Add a folder…"));
    fireEvent.click(getByText("Add a zip or SD card image…"));
    expect(onAddFolder).toHaveBeenCalledTimes(1);
    expect(onAddFile).toHaveBeenCalledTimes(1);
  });

  it("shows an import's progress with a Cancel, and holds everything else until it ends", () => {
    const { getByTestId, getByText, getAllByRole, getByRole, onCancelImport } = view({
      importing: { name: "Summer Open build", phase: "write", current: 1_288_490_188, total: 3_006_477_107 },
    });
    const row = getByTestId("build-import");
    expect(row.textContent).toContain(Messages.addingBuild("Summer Open build"));
    expect(row.textContent).toContain(Messages.addingBuildWrite("1.2 GB", "2.8 GB"));
    expect(getByRole("progressbar").getAttribute("aria-valuenow")).toBe("43");
    fireEvent.click(within(row).getByText("Cancel"));
    expect(onCancelImport).toHaveBeenCalledTimes(1);
    expect((getByText("Add a folder…") as HTMLButtonElement).disabled).toBe(true);
    expect(getAllByRole("radio").every((r) => (r as HTMLInputElement).disabled)).toBe(true);
  });

  it("says it is looking at the files before any byte is written", () => {
    const { getByTestId, getByRole } = view({
      importing: { name: "Build.zip", phase: "scan", current: 0, total: 0 },
    });
    expect(getByTestId("build-import").textContent).toContain("Looking at its files…");
    expect(getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
  });

  it("shows a refusal in full until it is closed", () => {
    const message = "This build has no codes: neither Project+/RSBE01.GCT nor Project+/NETPLAY.GCT.";
    const { getByRole, onDismissError } = view({ state: own, error: message });
    expect(getByRole("alert").textContent).toContain(message);
    fireEvent.click(within(getByRole("alert")).getByRole("button"));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it("lets nothing be switched or removed while a game is open, but still renamed and added", () => {
    const { getAllByRole, getByTestId, getByText } = view({
      disabledReason: "Close the game and any replay to change the build",
    });
    expect(getAllByRole("radio").every((r) => (r as HTMLInputElement).disabled)).toBe(true);
    const row = within(getByTestId("build-ba9876543210"));
    expect((row.getByText("Remove") as HTMLButtonElement).disabled).toBe(true);
    expect((row.getByText("Rename") as HTMLButtonElement).disabled).toBe(false);
    expect((getByText("Add a folder…") as HTMLButtonElement).disabled).toBe(false);
  });

  it("names the Project+ a build of an older release needs, and does not let it be picked", () => {
    const { getByTestId, getByRole } = view({
      state: { ...two, active: null, builds: [{ ...two.builds[1], olderRelease: "v3.1" }] },
    });
    expect(getByTestId("build-ba9876543210").textContent).toContain(Messages.buildOlderRelease("v3.2.1", "v3.1"));
    expect((getByRole("radio", { name: "Regional v2.2" }) as HTMLInputElement).disabled).toBe(true);
  });

  it("shows only the Add buttons, held, until the list is read", () => {
    const { queryAllByRole, getByText } = view({ state: null });
    expect(queryAllByRole("radio")).toHaveLength(0);
    expect((getByText("Add a folder…") as HTMLButtonElement).disabled).toBe(true);
  });
});
