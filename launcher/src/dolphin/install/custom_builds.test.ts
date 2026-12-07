import { FatImage } from "@brawl_assets/fat32";
import { Fat32Volume, SDHC_CAPACITY_UNIT } from "@brawl_assets/fat32_writer";
import { makeEmptyFat32Image, pattern } from "@brawl_assets/testing/fat_image";
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { CustomBuild, CustomBuildErrorCode, CustomBuildProgress } from "./custom_builds";
import {
  checkBuild,
  cleanName,
  CustomBuildError,
  CustomBuilds,
  customBuildStatus,
  findProjectPlusFolder,
  NEW_CARD_FREE_BYTES,
  newCardBytes,
  playCard,
} from "./custom_builds";
import { DiskSpaceError } from "./disk_space";
import type { PPlusBuild } from "./pplus_builds";
import { installPluginOnSdCard } from "./sd_card";
import { makeCard } from "./testing/stage_files";
import { makeZip } from "./testing/zip";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const info = (version: string) => Buffer.from(`<app>\n  <version>${version}</version>\n</app>\n`);
const NETPLAY = Buffer.from("netplay codes of ours");
const BUILDS: PPlusBuild[] = [
  { release: "v3.1.5", publishedAt: "2025-10-12", netplayGct: sha(Buffer.from("old codes")), infoVersion: "3.1" },
  { release: "v3.2.1", publishedAt: "2026-10-19", netplayGct: sha(NETPLAY), infoVersion: "3.2" },
];

/** A build's `Project+` folder: codes for the Wii only, a file with a long name, an empty folder. */
const buildFiles = (): Record<string, Buffer> => ({
  "RSBE01.GCT": Buffer.from("offline codes"),
  "info.xml": info("3.2"),
  "pf/stage/melee/STGFINAL.pac": pattern(70_000, 1),
  "pf/stage/melee/STGBATTLEFIELD_A_Very_Long_Name.pac": pattern(9000, 2),
  "pf/fighter/fox/FitFox00.pac": pattern(300_000, 3),
  "pf/menu3/data.cmnu": pattern(900, 4),
  "pf/empty.bin": Buffer.alloc(0),
});

let root: string;
let n = 0;

beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "custom-builds-"));
});

afterAll(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

async function writeTree(dir: string, files: Record<string, Buffer>) {
  for (const [p, data] of Object.entries(files)) {
    await fs.promises.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await fs.promises.writeFile(path.join(dir, p), data);
  }
}

async function cardFiles(image: string): Promise<Record<string, string>> {
  const card = await FatImage.open(image);
  const out: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const e of await card.readdir(dir)) {
      if (e.isDirectory) {
        out[`${dir}/${e.name}/`] = "";
        await walk(`${dir}/${e.name}`);
      } else {
        out[`${dir}/${e.name}`] = sha(await card.readFile(`${dir}/${e.name}`));
      }
    }
  };
  await walk("");
  await card.close();
  return out;
}

const expected = (files: Record<string, Buffer>) => {
  const out: Record<string, string> = { "/Project+/": "" };
  for (const [p, data] of Object.entries(files)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      out[`/Project+/${parts.slice(0, i).join("/")}/`] = "";
    }
    out[`/Project+/${p}`] = sha(data);
  }
  return out;
};

const code = async (p: Promise<unknown>): Promise<CustomBuildErrorCode | string> =>
  p.then(
    () => "added",
    (err) => (err instanceof CustomBuildError ? err.code : `${err}`),
  );

describe("CustomBuilds.add", () => {
  let dir: string;
  let store: CustomBuilds;
  const add = (source: string, extra: Partial<Parameters<CustomBuilds["add"]>[0]> = {}) =>
    store.add({ source, release: "v3.2.1", builds: BUILDS, ...extra });

  beforeEach(async () => {
    dir = path.join(root, `case-${n++}`);
    store = new CustomBuilds(path.join(dir, "netplay", "pplus", "builds"));
    await fs.promises.mkdir(dir, { recursive: true });
  });

  it("makes an SD card of a folder that has Project+ in it, and takes only that folder", async () => {
    const picked = path.join(dir, "My Tournament Build");
    await writeTree(path.join(picked, "Project+"), buildFiles());
    await fs.promises.mkdir(path.join(picked, "Project+", "rp"));
    await writeTree(picked, {
      "apps/installer/boot.dol": pattern(500, 9),
      "Project+/.DS_Store": Buffer.from("x"),
      "Project+/pf/._junk": Buffer.from("x"),
    });
    const progress: CustomBuildProgress[] = [];
    const build = await add(picked, { onProgress: (p) => progress.push(p) });

    expect(build).toMatchObject({
      name: "My Tournament Build",
      source: { kind: "folder", path: picked },
      codes: { netplay: false, offline: true },
      infoVersion: "3.2",
    });
    expect(build.id).toMatch(/^[0-9a-f]{12}$/);
    const image = store.imagePath(build.id);
    expect(await cardFiles(image)).toEqual({ ...expected(buildFiles()), "/Project+/rp/": "" });
    // The card: a whole number of 512 KiB, the game's room to write, and a clean check.
    expect(build.size).toBe((await fs.promises.stat(image)).size);
    expect(build.size % SDHC_CAPACITY_UNIT).toBe(0);
    const vol = await Fat32Volume.open(image);
    expect(await vol.check()).toEqual([]);
    expect(vol.clusterSize).toBe(4096);
    expect(vol.freeClusters() * vol.clusterSize).toBeGreaterThanOrEqual(NEW_CARD_FREE_BYTES);
    await vol.close();
    // Progress: a look at the source, then the bytes written, up to all of them.
    const total = Object.values(buildFiles()).reduce((sum, d) => sum + d.length, 0);
    expect(progress[0]).toEqual({ phase: "scan", current: 0, total: 0 });
    expect(progress[progress.length - 1]).toEqual({ phase: "write", current: total, total });
    expect(await store.list()).toEqual([build]);
    expect(await fs.promises.readdir(store.root)).toEqual([build.id]);
  });

  it("takes the Project+ folder itself, or one a level below what was picked", async () => {
    const card = path.join(dir, "OMG Build");
    await writeTree(path.join(card, "Project+"), buildFiles());
    const self = await add(path.join(card, "Project+"));
    expect(self.name).toBe("OMG Build");
    expect(await cardFiles(store.imagePath(self.id))).toEqual(expected(buildFiles()));

    const download = path.join(dir, "Build-v1.0");
    await writeTree(path.join(download, "Build", "project+"), buildFiles());
    await writeTree(download, { "readme.txt": Buffer.from("hi") });
    expect(await findProjectPlusFolder(download)).toBe(path.join(download, "Build", "project+"));
    const below = await add(download);
    expect(below.name).toBe("Build-v1.0");
    expect(await cardFiles(store.imagePath(below.id))).toEqual(expected(buildFiles()));
    expect(await findProjectPlusFolder(path.join(dir, "netplay"))).toBeNull();
  });

  it("makes an SD card of a zip, with Project+ at its root or in one folder", async () => {
    const zipped = (prefix: string) =>
      makeZip({
        [`${prefix}apps/boot.dol`]: pattern(100, 1),
        [`${prefix}Project+/`]: Buffer.alloc(0),
        [`${prefix}Project+/rp/`]: Buffer.alloc(0),
        "__MACOSX/Project+/pf/._x": Buffer.from("x"),
        ...Object.fromEntries(Object.entries(buildFiles()).map(([p, d]) => [`${prefix}Project+/${p}`, d])),
      });
    for (const [file, prefix] of [
      ["SG_v3.2.1_WII.zip", ""],
      ["Inside.zip", "Build/"],
    ]) {
      const zip = path.join(dir, file);
      await fs.promises.writeFile(zip, zipped(prefix));
      const build = await add(zip);
      expect(build.name).toBe(file.replace(".zip", ""));
      expect(build.source.kind).toBe("zip");
      expect(await cardFiles(store.imagePath(build.id))).toEqual({ ...expected(buildFiles()), "/Project+/rp/": "" });
      const vol = await Fat32Volume.open(store.imagePath(build.id));
      expect(await vol.check()).toEqual([]);
      await vol.close();
    }
  });

  it("copies an SD card image as it is, named after its folder when it is called sd.raw", async () => {
    const image = path.join(dir, "WI v2.2", "sd.raw");
    await fs.promises.mkdir(path.dirname(image));
    await makeCard(image, {
      "/Project+/NETPLAY.GCT": Buffer.from("their own netplay codes"),
      "/Project+/RSBE01.GCT": Buffer.from("offline"),
      "/Project+/pf/stage/melee/STGFINAL.pac": pattern(5000, 1),
      "/apps/boot.dol": pattern(100, 2),
    });
    const before = sha(await fs.promises.readFile(image));
    const build = await add(image);
    expect(build).toMatchObject({
      name: "WI v2.2",
      source: { kind: "image", path: image },
      codes: { netplay: true, offline: true },
      infoVersion: null,
    });
    expect(sha(await fs.promises.readFile(store.imagePath(build.id)))).toBe(before);
    expect(sha(await fs.promises.readFile(image))).toBe(before);
    // Without a clone (NTFS, ext4): the same bytes, with progress.
    const progress: CustomBuildProgress[] = [];
    const copied = await add(image, {
      clone: async () => {
        throw new Error("no clone here");
      },
      onProgress: (p) => progress.push(p),
    });
    expect(sha(await fs.promises.readFile(store.imagePath(copied.id)))).toBe(before);
    expect(progress[progress.length - 1]).toEqual({ phase: "write", current: build.size, total: build.size });
  });

  it("refuses what is not a build, without leaving anything", async () => {
    // A folder without Project+/pf.
    const empty = path.join(dir, "Nothing");
    await writeTree(empty, { "Project+/readme.txt": Buffer.from("x"), "pf/x.bin": Buffer.from("x") });
    expect(await code(add(empty))).toBe("not-a-build");
    await expect(add(empty)).rejects.toThrow(/no Project\+\/pf folder/);
    // No codes.
    const { "RSBE01.GCT": _, ...withoutCodes } = buildFiles();
    const noCodes = path.join(dir, "No codes");
    await writeTree(path.join(noCodes, "Project+"), withoutCodes);
    expect(await code(add(noCodes))).toBe("no-codes");
    await expect(add(noCodes)).rejects.toThrow(/neither Project\+\/RSBE01\.GCT nor Project\+\/NETPLAY\.GCT/);
    // An older Project+, by its info.xml and by a release's own netplay codes.
    const older = path.join(dir, "Older");
    await writeTree(path.join(older, "Project+"), { ...buildFiles(), "info.xml": info("3.1") });
    expect(await code(add(older))).toBe("other-release");
    await expect(add(older)).rejects.toThrow(/made for Project\+ v3\.1\. Brawl Online plays Project\+ v3\.2\.1/);
    const olderCodes = path.join(dir, "Older codes.zip");
    await fs.promises.writeFile(
      olderCodes,
      makeZip({ "Project+/NETPLAY.GCT": Buffer.from("old codes"), "Project+/pf/x.bin": Buffer.from("x") }),
    );
    await expect(add(olderCodes)).rejects.toThrow(/made for Project\+ v3\.1\.5/);
    // A zip without a build, a file that is neither a zip nor a card, a card without Project+.
    const zip = path.join(dir, "photos.zip");
    await fs.promises.writeFile(zip, makeZip({ "a/b.txt": Buffer.from("x") }));
    expect(await code(add(zip))).toBe("not-a-build");
    const text = path.join(dir, "notes.raw");
    await fs.promises.writeFile(text, pattern(4000, 1));
    expect(await code(add(text))).toBe("not-a-card");
    await expect(add(text)).rejects.toThrow("notes.raw is neither a zip nor an SD card image");
    const blank = path.join(dir, "blank.raw");
    await makeEmptyFat32Image(blank);
    expect(await code(add(blank))).toBe("not-a-build");
    expect(await code(add(path.join(dir, "gone")))).toBe("not-found");

    expect(await fs.promises.readdir(store.root)).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it("refuses before writing when the disk has no room for the card", async () => {
    const picked = path.join(dir, "Big");
    await writeTree(path.join(picked, "Project+"), buildFiles());
    const failure = await add(picked, { freeBytes: async () => 50 * 1024 * 1024 }).catch((err) => err);
    expect(failure).toBeInstanceOf(DiskSpaceError);
    expect(failure.message).toMatch(/the build/);
    expect(await fs.promises.readdir(store.root)).toEqual([]);
  });

  it("leaves nothing of a cancelled import, of a folder and of an image", async () => {
    const picked = path.join(dir, "Cancelled");
    await writeTree(path.join(picked, "Project+"), buildFiles());
    const abort = new AbortController();
    const cancelled = add(picked, {
      signal: abort.signal,
      onProgress: (p) => p.phase === "write" && p.current > 0 && abort.abort(),
    });
    expect(await code(cancelled)).toBe("cancelled");
    expect(await fs.promises.readdir(store.root)).toEqual([]);

    const image = path.join(dir, "card.raw");
    await makeCard(image, { "/Project+/RSBE01.GCT": Buffer.from("x"), "/Project+/pf/a.bin": pattern(100, 1) });
    const second = new AbortController();
    const cancelledCopy = add(image, {
      signal: second.signal,
      clone: async () => {
        throw new Error("no clone here");
      },
      onProgress: (p) => p.phase === "write" && second.abort(),
    });
    expect(await code(cancelledCopy)).toBe("cancelled");
    expect(await fs.promises.readdir(store.root)).toEqual([]);
    // Cancelled before it began.
    expect(await code(add(picked, { signal: second.signal }))).toBe("cancelled");
    expect(await store.list()).toEqual([]);
  });

  it("clears what an import the launcher died in left, and does not list it", async () => {
    await fs.promises.mkdir(path.join(store.root, "0123456789ab.partial"), { recursive: true });
    await fs.promises.writeFile(path.join(store.root, "0123456789ab.partial", "sd.raw"), "half");
    expect(await store.list()).toEqual([]);
    const picked = path.join(dir, "Next");
    await writeTree(path.join(picked, "Project+"), buildFiles());
    const build = await add(picked);
    expect(await fs.promises.readdir(store.root)).toEqual([build.id]);
  });
});

describe("CustomBuilds, the list", () => {
  let store: CustomBuilds;
  let builds: CustomBuild[];

  beforeEach(async () => {
    const dir = path.join(root, `case-${n++}`);
    store = new CustomBuilds(path.join(dir, "builds"));
    builds = [];
    for (const name of ["First", "Second"]) {
      await writeTree(path.join(dir, name, "Project+"), buildFiles());
      builds.push(await store.add({ source: path.join(dir, name), release: "v3.2.1", builds: BUILDS }));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  });

  it("lists the builds oldest first, and only those whose image and record are there", async () => {
    expect((await store.list()).map((b) => b.name)).toEqual(["First", "Second"]);
    expect(await store.get(builds[0].id)).toEqual(builds[0]);
    expect(await store.get("../../etc")).toBeNull();
    expect(await store.get("000000000000")).toBeNull();
    await fs.promises.rm(store.imagePath(builds[0].id));
    expect((await store.list()).map((b) => b.name)).toEqual(["Second"]);
    await fs.promises.writeFile(path.join(store.root, builds[1].id, "build.json"), "{ not json");
    await fs.promises.mkdir(path.join(store.root, "notes"));
    expect(await store.list()).toEqual([]);
  });

  it("renames a build, as one clean line", async () => {
    const renamed = await store.rename(builds[0].id, "  Winter\n Arcadian  2026 \u0007 ");
    expect(renamed.name).toBe("Winter Arcadian 2026");
    expect((await store.list()).map((b) => b.name)).toEqual(["Winter Arcadian 2026", "Second"]);
    // Nothing typed: the name stays.
    expect((await store.rename(builds[0].id, "   ")).name).toBe("Winter Arcadian 2026");
    expect(cleanName("x".repeat(100))).toHaveLength(60);
    await expect(store.rename("000000000000", "x")).rejects.toThrow(CustomBuildError);
  });

  it("removes a build's image and record", async () => {
    expect(await store.remove(builds[0].id)).toBe(true);
    expect(await store.remove(builds[0].id)).toBe(false);
    expect(await store.remove("..")).toBe(false);
    expect(await fs.promises.readdir(store.root)).toEqual([builds[1].id]);
    expect((await store.list()).map((b) => b.name)).toEqual(["Second"]);
  });

  it("says which card Play starts, where its online copy goes and where Project+'s own files come from", async () => {
    const ownCard = path.join(root, "User", "Wii", "sd.raw");
    const onlineCopyDir = path.join(root, "netplay", "pponline-sd");
    const base = { builds: store, ownCard, onlineCopyDir };
    // The launcher's own Project+: as before there were builds.
    expect(await playCard({ ...base, active: null })).toEqual({
      card: ownCard,
      build: null,
      outputDir: onlineCopyDir,
      stockCards: [ownCard],
    });
    // A custom build: its own image, a copy of its own, and the launcher's card for Project+'s files.
    expect(await playCard({ ...base, active: builds[1].id })).toEqual({
      card: store.imagePath(builds[1].id),
      build: builds[1],
      outputDir: path.join(onlineCopyDir, "build"),
      stockCards: [ownCard],
    });
    // Another build active: another source for the same copy, so its manifest sees the change.
    const first = await playCard({ ...base, active: builds[0].id });
    expect(first.outputDir).toBe(path.join(onlineCopyDir, "build"));
    expect(first.card).not.toBe(store.imagePath(builds[1].id));
    // Development and tests: the override first, the User template's card last.
    expect(
      (await playCard({ ...base, active: builds[0].id, stockOverride: "/cards/stock.raw", templateCard: "/t/sd.raw" }))
        .stockCards,
    ).toEqual(["/cards/stock.raw", ownCard, "/t/sd.raw"]);
    // A build that is gone (removed, or its folder deleted): the launcher's own.
    await store.remove(builds[0].id);
    expect(await playCard({ ...base, active: builds[0].id })).toMatchObject({ card: ownCard, build: null });
  });
});

describe("the online copy of the active build", () => {
  it("is made again from the card when another build becomes active, and leaves the own card's copy alone", async () => {
    const dir = path.join(root, `case-${n++}`);
    const store = new CustomBuilds(path.join(dir, "netplay", "pplus", "builds"));
    const ownCard = path.join(dir, "User", "Wii", "sd.raw");
    const onlineCopyDir = path.join(dir, "netplay", "pponline-sd");
    await fs.promises.mkdir(path.dirname(ownCard), { recursive: true });
    await makeCard(ownCard, { "/Project+/NETPLAY.GCT": NETPLAY, "/Project+/pf/own.bin": pattern(100, 1) });
    const added: CustomBuild[] = [];
    for (const [name, seed] of [
      ["A", 1],
      ["B", 2],
    ] as const) {
      await writeTree(path.join(dir, name, "Project+"), { ...buildFiles(), "pf/which.bin": pattern(50, seed) });
      added.push(await store.add({ source: path.join(dir, name), release: "v3.2.1", builds: BUILDS }));
    }
    const data = pattern(18_000, 7);
    const plugin = { data, sha256: sha(data), source: "plugin.rel" };
    const prepare = async (active: string | null) => {
      const play = await playCard({ active, builds: store, ownCard, onlineCopyDir });
      const result = await installPluginOnSdCard({
        sourceImage: play.card,
        outputDir: play.outputDir,
        plugin,
        protectedPaths: [ownCard, store.root],
      });
      return { action: result.action, which: (await cardFiles(result.image))["/Project+/pf/which.bin"] };
    };
    expect(await prepare(null)).toEqual({ action: "copied", which: undefined });
    expect(await prepare(added[0].id)).toEqual({ action: "copied", which: sha(pattern(50, 1)) });
    expect((await prepare(added[0].id)).action).toBe("unchanged");
    // Replays, on the own card, kept their copy meanwhile.
    expect((await prepare(null)).action).toBe("unchanged");
    expect(await prepare(added[1].id)).toEqual({ action: "copied", which: sha(pattern(50, 2)) });
    expect((await prepare(null)).action).toBe("unchanged");
    // The builds' images and the own card are as they were: only their copies got the plugin.
    expect((await cardFiles(store.imagePath(added[1].id)))["/Project+/pf/plugins/PPOnline.rel"]).toBeUndefined();
    expect((await cardFiles(ownCard))["/Project+/pf/plugins/PPOnline.rel"]).toBeUndefined();
  });
});

describe("checkBuild and customBuildStatus", () => {
  const facts = { hasPf: true, netplayCodes: null, offlineCodes: true, info: info("3.2") };

  it("keeps which codes a build has and its version", () => {
    expect(checkBuild(facts, "v3.2.1", BUILDS)).toEqual({
      codes: { netplay: false, offline: true },
      infoVersion: "3.2",
    });
    expect(checkBuild({ ...facts, netplayCodes: NETPLAY, info: null }, "v3.2.1", BUILDS)).toEqual({
      codes: { netplay: true, offline: true },
      infoVersion: null,
    });
    // A build's own netplay codes on the right version play.
    expect(checkBuild({ ...facts, netplayCodes: Buffer.from("mine") }, "v3.2.1", BUILDS).codes.netplay).toBe(true);
  });

  it("says what Settings shows next to a build", () => {
    const build: CustomBuild = {
      id: "0123456789ab",
      name: "A",
      source: { kind: "folder", path: "/a" },
      addedAt: "2026-11-29T00:00:00.000Z",
      size: 1,
      codes: { netplay: false, offline: true },
      infoVersion: "3.2",
    };
    expect(customBuildStatus(build, "v3.2.1", BUILDS)).toEqual({ bootsThrough: "offline", olderRelease: null });
    expect(
      customBuildStatus({ ...build, codes: { netplay: true, offline: true }, infoVersion: "3.1" }, "v3.2.1", BUILDS),
    ).toEqual({ bootsThrough: "netplay", olderRelease: "v3.1" });
    expect(customBuildStatus({ ...build, infoVersion: null }, "v3.2.1", BUILDS).olderRelease).toBeNull();
  });
});

describe("newCardBytes", () => {
  it("sizes a card to its files in 4 KiB clusters, plus room, in whole 512 KiB", () => {
    const small = newCardBytes({ dirs: ["pf"], files: [{ path: "pf/a.bin", size: 10 }] });
    expect(small % SDHC_CAPACITY_UNIT).toBe(0);
    // Never below what FAT32 needs.
    expect(small).toBeGreaterThanOrEqual(300 * 1024 * 1024);
    const files = Array.from({ length: 4000 }, (_, i) => ({
      path: `pf/dir${i % 40}/file with a long name ${i}.pac`,
      size: 500_001,
    }));
    const dirs = ["pf", ...Array.from({ length: 40 }, (_, i) => `pf/dir${i}`)];
    const big = newCardBytes({ dirs, files });
    const data = 4000 * Math.ceil(500_001 / 4096) * 4096;
    expect(big % SDHC_CAPACITY_UNIT).toBe(0);
    expect(big).toBeGreaterThan(data + NEW_CARD_FREE_BYTES);
    expect(big).toBeLessThan(data + NEW_CARD_FREE_BYTES + 16 * 1024 * 1024);
  });
});
