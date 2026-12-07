import { FatImage } from "@brawl_assets/fat32";
import { pattern } from "@brawl_assets/testing/fat_image";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DiskSpaceError } from "./disk_space";
import type { OnlineReference, StockFile } from "./online_card";
import { OnlineCardError, planOnlineCard, readOnlineReference } from "./online_card";
import type { PPlusRelease, PPlusTarget } from "./pplus_release";
import { sdCardPath } from "./pplus_release";
import { installPluginOnSdCard, sha256 } from "./sd_card";
import type { StockCardOptions } from "./stock_card";
import { findOrGetStockCard, stockCardFolder, stockCardTarget } from "./stock_card";
import { customCardFiles, makeCard, P, stockCardFiles } from "./testing/stage_files";

const RELEASE: PPlusRelease = { version: "v-test", url: "http://localhost/none.zip", size: 1_900_000_000, sha256: "0" };

let root: string;
let stock: string;
let custom: string;
let wrong: string;
let ref: OnlineReference;
let files: StockFile[];

beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "stock-card-"));
  stock = path.join(root, "stock.raw");
  custom = path.join(root, "custom.raw");
  wrong = path.join(root, "wrong.raw");
  await makeCard(stock, stockCardFiles());
  await makeCard(custom, customCardFiles());
  // A card that has the file, but not Project+'s.
  await makeCard(wrong, { ...stockCardFiles(), [`${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`]: pattern(64, 1) });
  let image = await FatImage.open(stock);
  ref = await readOnlineReference(image, RELEASE.version);
  await image.close();
  image = await FatImage.open(custom);
  files = (await planOnlineCard(image, ref)).stockFiles;
  await image.close();
  expect(files).toHaveLength(1);
});

afterAll(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe("findOrGetStockCard", () => {
  let storeDir: string;
  let kept: string;
  let installs: PPlusTarget[];
  let n = 0;

  /** The download: the release's card, launcher files and save template land in the target. */
  const download =
    (card: string): NonNullable<StockCardOptions["install"]> =>
    async ({ target, onProgress }) => {
      installs.push(target);
      onProgress?.({ phase: "download", current: 1, total: 2 });
      for (const file of [
        path.join(target.userFolder, "Launcher", "Project+ Netplay Launcher.dol"),
        path.join(target.storeDir, "NetplaySave", "save.bin"),
        path.join(target.storeDir, "pplus.json"),
      ]) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, "x");
      }
      await fs.promises.mkdir(target.downloadDir, { recursive: true });
      await fs.promises.mkdir(path.dirname(sdCardPath(target.userFolder)), { recursive: true });
      await fs.promises.copyFile(card, sdCardPath(target.userFolder));
      return "installed";
    };
  const failing: NonNullable<StockCardOptions["install"]> = async ({ target }) => {
    installs.push(target);
    throw new Error("fetch failed.");
  };
  const get = (candidates: string[], install = failing) =>
    findOrGetStockCard({ files, candidates, storeDir, release: RELEASE, install });

  beforeEach(async () => {
    storeDir = path.join(root, `case-${n++}`, "netplay", "pplus");
    kept = path.join(storeDir, "stock", "Wii", "sd.raw");
    installs = [];
  });

  it("downloads into a folder of its own, apart from the player's Project+ files", () => {
    expect(stockCardFolder(storeDir)).toBe(path.join(storeDir, "stock"));
    expect(stockCardTarget(storeDir)).toEqual({
      userFolder: path.join(storeDir, "stock"),
      storeDir: path.join(storeDir, "stock", "store"),
      downloadDir: path.join(storeDir, "stock", "downloads"),
    });
    expect(sdCardPath(stockCardTarget(storeDir).userFolder)).toBe(kept);
  });

  it("takes the first candidate that has the files: the override before the template", async () => {
    const template = path.join(root, "template.raw");
    await fs.promises.copyFile(stock, template);
    expect(await get([stock, template])).toBe(stock);
    expect(await get([template, stock])).toBe(template);
    expect(installs).toEqual([]);
  });

  it("skips a candidate that is missing, is the custom build itself or has another file", async () => {
    expect(await get([path.join(root, "none.raw"), custom, wrong, stock])).toBe(stock);
    expect(installs).toEqual([]);
  });

  it("takes the kept card after the candidates, without a download", async () => {
    await fs.promises.mkdir(path.dirname(kept), { recursive: true });
    await fs.promises.copyFile(stock, kept);
    expect(await get([custom])).toBe(kept);
    const other = path.join(root, "other-stock.raw");
    await fs.promises.copyFile(stock, other);
    expect(await get([other])).toBe(other);
    expect(installs).toEqual([]);
  });

  it("downloads the release when no card has the files, keeps only its card, and finds it next time", async () => {
    const progress: string[] = [];
    const card = await findOrGetStockCard({
      files,
      candidates: [custom],
      storeDir,
      release: RELEASE,
      install: download(stock),
      onProgress: (p) => progress.push(p.phase),
    });
    expect(card).toBe(kept);
    expect(installs).toEqual([stockCardTarget(storeDir)]);
    expect(progress).toEqual(["download"]);
    expect(await fs.promises.readdir(path.join(storeDir, "stock"))).toEqual(["Wii"]);
    expect(await fs.promises.readdir(path.join(storeDir, "stock", "Wii"))).toEqual(["sd.raw"]);
    // Nothing outside its folder.
    expect(await fs.promises.readdir(storeDir)).toEqual(["stock"]);
    expect(await get([custom])).toBe(kept);
    expect(installs).toHaveLength(1);
  });

  it("replaces a kept card that lacks the files", async () => {
    await fs.promises.mkdir(path.dirname(kept), { recursive: true });
    await fs.promises.copyFile(wrong, kept);
    expect(await get([], download(stock))).toBe(kept);
    expect(installs).toHaveLength(1);
    expect(sha256(await fs.promises.readFile(kept))).toBe(sha256(await fs.promises.readFile(stock)));
  });

  it("says what failed and what to do when the download fails, and keeps its part for the next try", async () => {
    const part = path.join(stockCardTarget(storeDir).downloadDir, "pplus-v-test.zip.part");
    await fs.promises.mkdir(path.dirname(part), { recursive: true });
    await fs.promises.writeFile(part, "half");
    const failure = await get([custom]).catch((err) => err);
    expect(failure).toBeInstanceOf(OnlineCardError);
    expect(failure.message).toBe(
      "Your SD card is a custom build of Project+: 1 of its stage files load another layout than Project+ v-test's, " +
        "and to play online the launcher's copy of the card gets Project+'s own instead. Downloading them " +
        "(Project+ v-test, 1.9 GB, once) failed: fetch failed. Check your connection and press Play again: " +
        "the download continues where it stopped.",
    );
    expect(await fs.promises.readFile(part, "utf8")).toBe("half");
  });

  it("fails when the downloaded card does not have the files either", async () => {
    await expect(get([], download(wrong))).rejects.toThrow(/card that was downloaded .* does not have them all/);
  });

  it("passes a full disk on as it is", async () => {
    const full: NonNullable<StockCardOptions["install"]> = async () => {
      throw new DiskSpaceError("Not enough disk space for Project+'s game files.");
    };
    await expect(get([], full)).rejects.toThrow(DiskSpaceError);
  });

  it("refuses Play with that message, before the card is copied", async () => {
    const out = path.join(storeDir, "..", "pponline-sd");
    const data = pattern(18_000, 1);
    const install = () =>
      installPluginOnSdCard({
        sourceImage: custom,
        outputDir: out,
        plugin: { data, sha256: sha256(data), source: "plugin.rel" },
        online: {
          reference: ref,
          stockCard: (need) =>
            findOrGetStockCard({ files: need, candidates: [], storeDir, release: RELEASE, install: failing }),
        },
      });
    await expect(install()).rejects.toThrow(OnlineCardError);
    await expect(install()).rejects.toThrow(
      /Downloading them \(Project\+ v-test, 1\.9 GB, once\) failed: fetch failed\./,
    );
    expect(await fs.promises.readdir(out)).toEqual([]);
  });
});
