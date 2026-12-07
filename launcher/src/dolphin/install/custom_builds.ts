// Custom builds of Project+ the player added in Settings (a tournament build, their own build).
// Each is imported into an SD card image of its own, `<netplay>/pplus/builds/<id>/sd.raw`, with a
// small record next to it (`build.json`). The launcher's own Project+ card in the User folder is
// never replaced, and what the player picked is only read: a folder with `Project+` in it (a Wii
// SD card's layout), a zip of one, or an SD card image.
//
// A folder or a zip becomes a new FAT32 card: only its `Project+` folder is taken (what the game
// reads on Dolphin; a Wii card's `apps` and `private` are for the console), on a volume sized to
// it plus some free space for what the game writes. An image is copied as it is.
//
// Play starts the active build (the `activeProjectPlusBuild` setting; none: the launcher's own
// card) from the launcher's online copy of its image (sd_card.ts), which is where it gets our
// plugin and Project+'s stage layouts (online_card.ts).
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { FatImage } from "@brawl_assets/fat32";
import { Fat32Volume, formatFat32Image, SDHC_CAPACITY_UNIT } from "@brawl_assets/fat32_writer";
import { randomBytes } from "crypto";
import fs from "fs";
import { async as AsyncStreamZip } from "node-stream-zip";
import path from "path";
import type { ByteProgress } from "utils/copy_file";
import { copyFileWithProgress } from "utils/copy_file";

import type { FreeBytes } from "./disk_space";
import { ensureFreeSpace, freeDiskBytes } from "./disk_space";
import type { PPlusBuild } from "./pplus_builds";
import { compareVersions, otherProjectPlusBuildOf, PPLUS_BUILDS, readInfoVersion } from "./pplus_builds";

export const CUSTOM_BUILD_IMAGE_NAME = "sd.raw";
const RECORD_NAME = "build.json";
const PROJECT_PLUS = "Project+";
const NETPLAY_CODES = "NETPLAY.GCT";
const OFFLINE_CODES = "RSBE01.GCT";
const INFO_XML = "info.xml";
const MAX_NAME = 60;
const CLUSTER = 4096;
/** Room on a new card for what the game writes to it (its replays, the Code Menu's file). */
export const NEW_CARD_FREE_BYTES = 128 * 1024 * 1024;
/** FAT32's largest file. */
const MAX_FILE = 0xffffffff;

export type CustomBuildSourceKind = "folder" | "zip" | "image";

export type CustomBuild = {
  id: string;
  name: string;
  /** What it was imported from, for the player to recognise it. Never read again. */
  source: { kind: CustomBuildSourceKind; path: string };
  addedAt: string;
  /** The image's size in bytes. */
  size: number;
  /** The codesets on the card: P+'s Netplay Launcher needs the first, its Offline Launcher the second. */
  codes: { netplay: boolean; offline: boolean };
  /** info.xml's <version> ("3.2"), or null. */
  infoVersion: string | null;
};

export type CustomBuildErrorCode =
  | "not-found" // nothing at the path
  | "not-a-build" // no Project+ folder with pf in it
  | "no-codes" // neither codeset
  | "other-release" // made for another Project+ release
  | "not-a-card" // a file that is neither a zip nor a FAT32 card
  | "bad-file" // a file a FAT32 card cannot hold
  | "cancelled"
  | "unknown-build"; // no build of that id

export class CustomBuildError extends Error {
  constructor(readonly code: CustomBuildErrorCode, message: string) {
    super(message);
  }
}

/** `scan`: the source is read to see what it is; `write`: bytes written to the new image. */
export type CustomBuildProgress = { phase: "scan" | "write"; current: number; total: number };

// ------------------------------------------------------------------ what the player picked

type SourceFile = { path: string; size: number; read: () => Promise<Buffer> };
/** The `Project+` folder of a source: its files and folders by path inside it ("pf/stage/melee/STGFINAL.pac"). */
type SourceTree = { files: SourceFile[]; dirs: string[]; close: () => Promise<void> };

const isProjectPlus = (name: string) => name.toLowerCase() === PROJECT_PLUS.toLowerCase();
/** Files a Mac or Windows left in a folder or a zip: not the build's. */
const isClutter = (name: string) => name === ".DS_Store" || name.startsWith("._") || name === "__MACOSX";

/**
 * The `Project+` folder for a folder the player picked: the folder itself, one in it (an SD
 * card's root), or one a level below (an extracted download, `Build/Project+`). Null: none.
 */
export async function findProjectPlusFolder(picked: string): Promise<string | null> {
  if (isProjectPlus(path.basename(path.resolve(picked)))) {
    return picked;
  }
  const folders = async (dir: string) =>
    (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  const top = await folders(picked);
  const direct = top.find(isProjectPlus);
  if (direct) {
    return path.join(picked, direct);
  }
  for (const name of top.sort()) {
    const inner = (await folders(path.join(picked, name))).find(isProjectPlus);
    if (inner) {
      return path.join(picked, name, inner);
    }
  }
  return null;
}

async function folderTree(root: string, signal?: AbortSignal): Promise<SourceTree> {
  const tree: SourceTree = { files: [], dirs: [], close: async () => undefined };
  const walk = async (dir: string, rel: string) => {
    throwIfCancelled(signal);
    for (const e of (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (isClutter(e.name)) {
        continue;
      }
      const full = path.join(dir, e.name);
      const p = rel ? `${rel}/${e.name}` : e.name;
      // A link is followed: what counts is what the game would read there.
      const stat = e.isSymbolicLink() ? await fs.promises.stat(full).catch(() => null) : null;
      if (e.isDirectory() || stat?.isDirectory()) {
        tree.dirs.push(p);
        await walk(full, p);
      } else if (e.isFile() || stat?.isFile()) {
        const size = stat?.size ?? (await fs.promises.stat(full)).size;
        tree.files.push({ path: p, size, read: () => fs.promises.readFile(full) });
      }
    }
  };
  await walk(root, "");
  return tree;
}

/**
 * The `Project+` folder inside a zip: at its root, or one folder down. The shallowest one with
 * `pf` in it. Null: none.
 */
async function zipTree(file: string): Promise<SourceTree | null> {
  const zip = new AsyncStreamZip({ file, storeEntries: true });
  try {
    const entries = Object.values(await zip.entries());
    const match = (name: string) => /^((?:[^/]+\/)?)project\+\/pf\//i.exec(name.replace(/\\/g, "/"));
    const prefixes = entries.map((e) => match(e.name)?.[1]).filter((p): p is string => p !== undefined);
    if (prefixes.length === 0) {
      await zip.close();
      return null;
    }
    const prefix = prefixes.sort((a, b) => a.length - b.length)[0];
    const root = prefix.length + PROJECT_PLUS.length + 1;
    const tree: SourceTree = { files: [], dirs: [], close: () => zip.close() };
    const dirs = new Set<string>();
    for (const e of entries) {
      const name = e.name.replace(/\\/g, "/");
      if (!name.toLowerCase().startsWith(`${prefix}${PROJECT_PLUS}/`.toLowerCase())) {
        continue;
      }
      const parts = name.slice(root).split("/").filter(Boolean);
      if (parts.length === 0 || parts.some((p) => isClutter(p) || p === "." || p === "..")) {
        continue;
      }
      // A zip need not list its folders: every file's folders are made.
      for (let i = 1; i < parts.length + (e.isDirectory ? 1 : 0); i++) {
        dirs.add(parts.slice(0, i).join("/"));
      }
      if (!e.isDirectory) {
        tree.files.push({ path: parts.join("/"), size: e.size, read: () => zip.entryData(e.name) });
      }
    }
    tree.dirs = [...dirs].sort();
    return tree;
  } catch (err) {
    await zip.close().catch(() => undefined);
    throw err;
  }
}

function throwIfCancelled(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new CustomBuildError("cancelled", "The import was cancelled.");
  }
}

// ------------------------------------------------------------------ checks

/** What tells whether a card can be played: its codesets and its info.xml. */
type BuildFacts = { hasPf: boolean; netplayCodes: Buffer | null; offlineCodes: boolean; info: Buffer | null };

/**
 * Refuses what Play could not start or would desync at once: a folder that is not a build's, a
 * card without codes, and a build of an older Project+ release (the rule Play has for a card:
 * pplus_builds.ts). Returns what the record keeps.
 */
export function checkBuild(
  facts: BuildFacts,
  release: string,
  builds: PPlusBuild[] = PPLUS_BUILDS,
): Pick<CustomBuild, "codes" | "infoVersion"> {
  if (!facts.hasPf) {
    throw new CustomBuildError(
      "not-a-build",
      `This is not a Project+ build: it has no Project+/pf folder. Pick the folder that has "Project+" in it ` +
        `(the root of the build's SD card), a zip of it, or an SD card image.`,
    );
  }
  if (!facts.netplayCodes && !facts.offlineCodes) {
    throw new CustomBuildError(
      "no-codes",
      `This build has no codes: neither Project+/${OFFLINE_CODES} nor Project+/${NETPLAY_CODES}. ` +
        `The game cannot start from it. Use the build's complete SD card.`,
    );
  }
  const other = otherProjectPlusBuildOf(facts.netplayCodes, facts.info, release, builds);
  if (other) {
    throw new CustomBuildError(
      "other-release",
      `This build is made for Project+ ${other}. Brawl Online plays Project+ ${release}: ` +
        `a build of another version desyncs against everyone else. Ask the build's makers for one based on ${release}.`,
    );
  }
  return {
    codes: { netplay: facts.netplayCodes !== null, offline: facts.offlineCodes },
    infoVersion: facts.info ? readInfoVersion(facts.info) : null,
  };
}

async function treeFacts(tree: SourceTree): Promise<BuildFacts> {
  const top = (name: string) => tree.files.find((f) => f.path.toLowerCase() === name.toLowerCase() && f.size > 0);
  const netplay = top(NETPLAY_CODES);
  const info = top(INFO_XML);
  return {
    hasPf: tree.dirs.some((d) => d.toLowerCase() === "pf") || tree.files.some((f) => /^pf\//i.test(f.path)),
    netplayCodes: netplay ? await netplay.read() : null,
    offlineCodes: top(OFFLINE_CODES) !== undefined,
    info: info ? await info.read() : null,
  };
}

async function imageFacts(image: string): Promise<BuildFacts> {
  const card = await FatImage.open(image);
  try {
    const read = async (file: string) => {
      const entry = await card.stat(file);
      return entry && !entry.isDirectory && entry.size > 0 ? card.readFile(file) : null;
    };
    const pf = await card.stat(`/${PROJECT_PLUS}/pf`);
    return {
      hasPf: pf !== null && pf.isDirectory,
      netplayCodes: await read(`/${PROJECT_PLUS}/${NETPLAY_CODES}`),
      offlineCodes: (await read(`/${PROJECT_PLUS}/${OFFLINE_CODES}`)) !== null,
      info: await read(`/${PROJECT_PLUS}/${INFO_XML}`),
    };
  } finally {
    await card.close();
  }
}

// ------------------------------------------------------------------ a new card from a folder

/**
 * The size of a new card for `tree`: its files and folders in 4 KiB clusters, the FATs for them,
 * NEW_CARD_FREE_BYTES of room, up to the next 512 KiB (an SD card's capacity unit).
 */
export function newCardBytes(tree: Pick<SourceTree, "dirs"> & { files: { path: string; size: number }[] }): number {
  const clusters = (bytes: number) => Math.max(1, Math.ceil(bytes / CLUSTER));
  // A directory entry is 32 bytes, and a long name takes one more per 13 characters.
  const entryBytes = (p: string) => (1 + Math.ceil((path.posix.basename(p).length + 1) / 13)) * 32;
  const inDir = new Map<string, number>();
  for (const p of [PROJECT_PLUS, ...tree.dirs.map((d) => `${PROJECT_PLUS}/${d}`)]) {
    inDir.set(p, 64);
  }
  const add = (p: string) => {
    const parent = path.posix.dirname(p);
    inDir.set(parent, (inDir.get(parent) ?? 64) + entryBytes(p));
  };
  tree.dirs.forEach((d) => add(`${PROJECT_PLUS}/${d}`));
  let data = 0;
  for (const f of tree.files) {
    add(`${PROJECT_PLUS}/${f.path}`);
    data += f.size === 0 ? 0 : clusters(f.size);
  }
  for (const bytes of inDir.values()) {
    data += clusters(bytes);
  }
  const content = (data + 16) * CLUSTER + NEW_CARD_FREE_BYTES;
  // Two FATs of four bytes a cluster, and the reserved sectors.
  const overhead = 2 * Math.ceil(content / CLUSTER) * 4 + 1024 * 1024;
  const least = 300 * 1024 * 1024; // FAT32 needs 65,525 clusters
  return Math.ceil(Math.max(content + overhead, least) / SDHC_CAPACITY_UNIT) * SDHC_CAPACITY_UNIT;
}

async function writeNewCard(
  image: string,
  tree: SourceTree,
  onProgress: ((p: CustomBuildProgress) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  await formatFat32Image(image, newCardBytes(tree));
  const total = tree.files.reduce((sum, f) => sum + f.size, 0);
  let done = 0;
  onProgress?.({ phase: "write", current: 0, total });
  const vol = await Fat32Volume.open(image, { writable: true });
  try {
    await vol.mkdir(`/${PROJECT_PLUS}`);
    for (const dir of tree.dirs) {
      await vol.mkdir(`/${PROJECT_PLUS}/${dir}`);
    }
    for (const file of tree.files) {
      throwIfCancelled(signal);
      const data = await file.read();
      try {
        await vol.writeFile(`/${PROJECT_PLUS}/${file.path}`, data);
      } catch (err) {
        throw new CustomBuildError(
          "bad-file",
          `${PROJECT_PLUS}/${file.path} cannot be put on an SD card: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      done += file.size;
      onProgress?.({ phase: "write", current: done, total });
    }
    await vol.flush();
    const problems = await vol.check();
    if (problems.length > 0) {
      throw new Error(`The new SD card did not pass its check: ${problems.slice(0, 3).join("; ")}`);
    }
  } finally {
    await vol.close();
  }
}

// ------------------------------------------------------------------ the store

function defaultName(source: string, kind: CustomBuildSourceKind): string {
  const resolved = path.resolve(source);
  let name = kind === "folder" ? path.basename(resolved) : path.basename(resolved, path.extname(resolved));
  // "Project+" and "sd" say nothing: the folder they are in does.
  if (isProjectPlus(name) || /^sd$/i.test(name) || name === "") {
    name = path.basename(path.dirname(resolved)) || name;
  }
  return cleanName(name) || "Custom build";
}

/** A name as it is shown: one line, no control characters, not too long. */
export function cleanName(name: string): string {
  return [...name]
    .map((ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME)
    .trim();
}

const isId = (id: string) => /^[0-9a-f]{12}$/.test(id);

function parseRecord(v: unknown, id: string): CustomBuild | null {
  const o = v as CustomBuild;
  if (!o || o.id !== id || typeof o.name !== "string" || typeof o.size !== "number" || !o.source || !o.codes) {
    return null;
  }
  return {
    id,
    name: cleanName(o.name) || "Custom build",
    source: { kind: o.source.kind, path: String(o.source.path) },
    addedAt: String(o.addedAt),
    size: o.size,
    codes: { netplay: o.codes.netplay === true, offline: o.codes.offline === true },
    infoVersion: typeof o.infoVersion === "string" ? o.infoVersion : null,
  };
}

export type CustomBuildImport = {
  /** A folder, a zip or an SD card image. Only read. */
  source: string;
  /** The Project+ release the launcher plays. */
  release: string;
  onProgress?: (progress: CustomBuildProgress) => void;
  /** Aborting it stops the import: nothing of it is left. */
  signal?: AbortSignal;
  /** Test hooks. */
  builds?: PPlusBuild[];
  freeBytes?: FreeBytes;
  clone?: (src: string, dst: string) => Promise<void>;
};

/** The player's custom builds in `root` (`<netplay>/pplus/builds`). */
export class CustomBuilds {
  constructor(readonly root: string) {}

  imagePath(id: string): string {
    return path.join(this.root, id, CUSTOM_BUILD_IMAGE_NAME);
  }

  /** Every build whose record and image are there, oldest first. */
  async list(): Promise<CustomBuild[]> {
    const out: CustomBuild[] = [];
    for (const id of await fs.promises.readdir(this.root).catch(() => [] as string[])) {
      const build = isId(id) ? await this.get(id) : null;
      if (build) {
        out.push(build);
      }
    }
    return out.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<CustomBuild | null> {
    if (!isId(id)) {
      return null;
    }
    try {
      const record = parseRecord(
        JSON.parse(await fs.promises.readFile(path.join(this.root, id, RECORD_NAME), "utf8")),
        id,
      );
      await fs.promises.access(this.imagePath(id));
      return record;
    } catch {
      return null;
    }
  }

  private async write(build: CustomBuild, dir = path.join(this.root, build.id)) {
    const tmp = path.join(dir, `${RECORD_NAME}.tmp`);
    await fs.promises.writeFile(tmp, JSON.stringify(build, null, 2) + "\n");
    await fs.promises.rename(tmp, path.join(dir, RECORD_NAME));
  }

  async rename(id: string, name: string): Promise<CustomBuild> {
    const build = await this.get(id);
    const cleaned = cleanName(name);
    if (!build) {
      throw new CustomBuildError("unknown-build", "That build is no longer there.");
    }
    if (cleaned === "") {
      return build;
    }
    const next = { ...build, name: cleaned };
    await this.write(next);
    return next;
  }

  /** Deletes a build's image and record. False: there was none. */
  async remove(id: string): Promise<boolean> {
    if (!isId(id) || !(await fs.promises.stat(path.join(this.root, id)).catch(() => null))) {
      return false;
    }
    await fs.promises.rm(path.join(this.root, id), { recursive: true, force: true });
    return true;
  }

  /**
   * Imports a build. It is made in a folder of another name and moved into place when it is
   * whole, so a cancelled or failed import, or one the launcher died in, leaves no build (what
   * such an import left is deleted by the next one).
   */
  async add(opts: CustomBuildImport): Promise<CustomBuild> {
    const { source, release, onProgress, signal } = opts;
    const stat = await fs.promises.stat(source).catch(() => null);
    if (!stat) {
      throw new CustomBuildError("not-found", `${source} is not there any more.`);
    }
    await fs.promises.mkdir(this.root, { recursive: true });
    for (const left of await fs.promises.readdir(this.root)) {
      if (left.endsWith(".partial")) {
        await fs.promises.rm(path.join(this.root, left), { recursive: true, force: true });
      }
    }
    const id = randomBytes(6).toString("hex");
    const partial = path.join(this.root, `${id}.partial`);
    const image = path.join(partial, CUSTOM_BUILD_IMAGE_NAME);
    let tree: SourceTree | null = null;
    try {
      onProgress?.({ phase: "scan", current: 0, total: 0 });
      let kind: CustomBuildSourceKind;
      let facts: Pick<CustomBuild, "codes" | "infoVersion">;
      if (stat.isDirectory()) {
        kind = "folder";
        const folder = await findProjectPlusFolder(source);
        tree = folder ? await folderTree(folder, signal) : { files: [], dirs: [], close: async () => undefined };
      } else if (await isZip(source)) {
        kind = "zip";
        tree = (await zipTree(source)) ?? { files: [], dirs: [], close: async () => undefined };
      } else {
        kind = "image";
      }
      throwIfCancelled(signal);
      if (tree) {
        facts = checkBuild(await treeFacts(tree), release, opts.builds);
        const tooBig = tree.files.find((f) => f.size > MAX_FILE);
        if (tooBig) {
          throw new CustomBuildError(
            "bad-file",
            `${PROJECT_PLUS}/${tooBig.path} is larger than 4 GB, more than an SD card's file can be.`,
          );
        }
        await ensureFreeSpace(this.root, newCardBytes(tree), "the build", opts.freeBytes ?? freeDiskBytes);
        await fs.promises.mkdir(partial);
        await writeNewCard(image, tree, onProgress, signal);
      } else {
        try {
          // (The writer's reader takes FAT32 only, which is what the game's card is.)
          await (await Fat32Volume.open(source)).close();
        } catch {
          throw new CustomBuildError(
            "not-a-card",
            `${path.basename(source)} is neither a zip nor an SD card image (a FAT32 card such as Dolphin's sd.raw).`,
          );
        }
        facts = checkBuild(await imageFacts(source), release, opts.builds);
        await ensureFreeSpace(this.root, stat.size, "the build", opts.freeBytes ?? freeDiskBytes);
        await fs.promises.mkdir(partial);
        const progress: ByteProgress = (current, total) => {
          throwIfCancelled(signal);
          onProgress?.({ phase: "write", current, total });
        };
        await copyFileWithProgress(source, image, { onProgress: progress, clone: opts.clone });
      }
      throwIfCancelled(signal);
      const build: CustomBuild = {
        id,
        name: defaultName(source, kind),
        source: { kind, path: path.resolve(source) },
        addedAt: new Date().toISOString(),
        size: (await fs.promises.stat(image)).size,
        ...facts,
      };
      await this.write(build, partial);
      await fs.promises.rename(partial, path.join(this.root, id));
      return build;
    } catch (err) {
      await fs.promises.rm(partial, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    } finally {
      await tree?.close().catch(() => undefined);
    }
  }
}

/** A zip by its first bytes ("PK"), whatever the file is called. */
async function isZip(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, "r");
  try {
    const head = Buffer.alloc(4);
    await fh.read(head, 0, 4, 0);
    return head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) && (head[3] === 4 || head[3] === 6);
  } finally {
    await fh.close();
  }
}

// ------------------------------------------------------------------ which card Play starts

/** What Settings says about a build next to its name. */
export type CustomBuildStatus = {
  /** The launcher file that boots it: without netplay codes, P+'s Offline Launcher. */
  bootsThrough: "netplay" | "offline";
  /** Its info.xml says an older Project+ than `release`'s ("v3.1"); null: not older. */
  olderRelease: string | null;
};

export function customBuildStatus(
  build: CustomBuild,
  release: string,
  builds: PPlusBuild[] = PPLUS_BUILDS,
): CustomBuildStatus {
  const ours = builds.find((b) => b.release === release);
  const older =
    build.infoVersion && ours?.infoVersion && compareVersions(build.infoVersion, ours.infoVersion) < 0
      ? `v${build.infoVersion.replace(/^v/i, "")}`
      : null;
  return { bootsThrough: build.codes.netplay ? "netplay" : "offline", olderRelease: older };
}

export type PlayCard = {
  /** The card Play's online copy is made from. Only read. */
  card: string;
  /** The custom build it is, or null for the launcher's own card. */
  build: CustomBuild | null;
  /** The folder of the launcher's online copy of it (sd_card.ts). */
  outputDir: string;
  /**
   * Cards of the release to take Project+'s own files from for a custom build's conversion, in
   * order (stock_card.ts): with a custom build active, the launcher's own card is that.
   */
  stockCards: string[];
};

/**
 * The card Play starts: the active custom build's image, or the launcher's own card when none is
 * active or the active one is gone (`build` is then null: the caller resets the setting).
 *
 * A custom build's online copy has a folder of its own inside the own card's (`build`), so that
 * replays and spectating, which stay on the launcher's own card, keep their copy while a game
 * runs on the build's, and neither is copied again each time the other is used. Its manifest
 * names the build's image: another build made active is copied and converted afresh.
 */
export async function playCard(opts: {
  active: string | null;
  builds: CustomBuilds;
  /** The launcher's own Project+ card (`<User>/Wii/sd.raw`). */
  ownCard: string;
  /** `patchedSdCardFolder(netplay)`. */
  onlineCopyDir: string;
  /** Development and tests: cards tried before the own one (`PPO_PPLUS_STOCK_CARD`), and after it (the User template's). */
  stockOverride?: string | null;
  templateCard?: string | null;
}): Promise<PlayCard> {
  const build = opts.active ? await opts.builds.get(opts.active) : null;
  const stockCards = [opts.stockOverride, opts.ownCard, opts.templateCard].filter((c): c is string => !!c);
  if (!build) {
    return { card: opts.ownCard, build: null, outputDir: opts.onlineCopyDir, stockCards };
  }
  return {
    card: opts.builds.imagePath(build.id),
    build,
    outputDir: path.join(opts.onlineCopyDir, "build"),
    stockCards,
  };
}
