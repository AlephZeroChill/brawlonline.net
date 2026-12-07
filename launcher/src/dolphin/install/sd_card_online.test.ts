// installPluginOnSdCard with `online`: the copy of a custom build is made the card it plays online
// with (online_card.ts), a card of Project+ itself is left alone, and the verdict is kept in the
// manifest.

import { FatImage } from "@brawl_assets/fat32";
import { Fat32Volume } from "@brawl_assets/fat32_writer";
import { pattern } from "@brawl_assets/testing/fat_image";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { OnlineReference, StockFile } from "./online_card";
import {
  ONLINE_CARD_VERSION,
  OnlineCardError,
  onlineReferenceId,
  parseSlotFile,
  readOnlineReference,
} from "./online_card";
import type { PatchedSdManifest, PluginBinary } from "./sd_card";
import { installPluginOnSdCard, SdCardInUseError, sha256 } from "./sd_card";
import { customCardFiles, makeCard, P, stagePac, stockCardFiles } from "./testing/stage_files";

const NIGHT = `${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`;

let root: string;
let stock: string;
let ref: OnlineReference;
let n = 0;

const plugin = (seed: number): PluginBinary => {
  const data = pattern(18_000, seed);
  return { data, sha256: sha256(data), source: `plugin-${seed}.rel` };
};

async function fileHash(file: string) {
  return sha256(await fs.promises.readFile(file));
}

async function readOnCard(image: string, sdPath: string): Promise<Buffer | null> {
  const fat = await FatImage.open(image);
  try {
    return (await fat.exists(sdPath)) ? await fat.readFile(sdPath) : null;
  } finally {
    await fat.close();
  }
}

async function referenceOf(card: string, release = "v-test") {
  const image = await FatImage.open(card);
  try {
    return await readOnlineReference(image, release);
  } finally {
    await image.close();
  }
}

beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sd-online-"));
  stock = path.join(root, "stock.raw");
  await makeCard(stock, stockCardFiles());
  ref = await referenceOf(stock);
});

afterAll(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe("installPluginOnSdCard, the card it plays online with", () => {
  let source: string;
  let out: string;
  let image: string;
  let logs: string[];
  let asked: StockFile[][];
  let stockCard: string | null;

  const install = (extra: Partial<Parameters<typeof installPluginOnSdCard>[0]> = {}, reference = ref) =>
    installPluginOnSdCard({
      sourceImage: source,
      outputDir: out,
      plugin: plugin(1),
      log: (m) => logs.push(m),
      online: {
        reference,
        stockCard: async (files) => {
          asked.push(files);
          return stockCard;
        },
        keepFreeBytes: 64 * 1024,
      },
      ...extra,
    });
  const manifest = async (): Promise<PatchedSdManifest> =>
    JSON.parse(await fs.promises.readFile(path.join(out, "manifest.json"), "utf8"));
  const compared = () => logs.filter((m) => m.includes("against Project+'s")).length;

  beforeEach(async () => {
    const dir = path.join(root, `case-${n++}`);
    source = path.join(dir, "User", "Wii", "sd.raw");
    out = path.join(dir, "netplay", "pponline-sd");
    image = path.join(out, "sd.raw");
    await fs.promises.mkdir(path.dirname(source), { recursive: true });
    logs = [];
    asked = [];
    stockCard = stock;
  });

  it("leaves Project+'s own card as it is: checked once, nothing written, nothing asked for", async () => {
    await makeCard(source, stockCardFiles());
    // The copy an earlier launcher made, before there was a conversion.
    expect((await install({ online: undefined })).action).toBe("copied");
    expect((await manifest()).online).toBeUndefined();
    const before = await fileHash(image);

    expect((await install()).action).toBe("unchanged");
    expect(await fileHash(image)).toBe(before);
    expect(compared()).toBe(1);
    expect((await manifest()).online).toEqual({
      version: ONLINE_CARD_VERSION,
      reference: onlineReferenceId(ref),
      converted: false,
      summary: "agrees with Project+ (4 stage entries)",
    });
    expect((await manifest()).size).toBeUndefined();

    // The verdict is in the manifest: the card is not read again.
    expect((await install()).action).toBe("unchanged");
    expect(compared()).toBe(1);
    expect(asked).toEqual([]);
    expect(await fileHash(image)).toBe(before);
  });

  it("makes a fresh copy of Project+'s card the same bytes with and without the check", async () => {
    await makeCard(source, stockCardFiles());
    expect((await install()).action).toBe("copied");
    expect((await manifest()).online?.converted).toBe(false);
    for (const [file, data] of Object.entries(stockCardFiles())) {
      expect((await readOnCard(image, file))!.equals(data), file).toBe(true);
    }
    expect(asked).toEqual([]);
  });

  it("converts the fresh copy of a custom build, never its card, and not again", async () => {
    await makeCard(source, customCardFiles());
    const sourceBefore = await fileHash(source);
    const stockBefore = await fileHash(stock);
    expect((await install()).action).toBe("copied");
    expect(asked).toHaveLength(1);
    expect(asked[0].map((f) => f.path)).toEqual([NIGHT]);
    expect((await readOnCard(image, NIGHT))!.equals(stagePac({ collision: 2 }))).toBe(true);
    expect(parseSlotFile((await readOnCard(image, `${P}/pf/stage/stageslot/01.asl`))!)).toHaveLength(2);
    expect(await readOnCard(image, `${P}/st/st_0001.bin`)).toBeNull();
    expect((await readOnCard(image, "/Project+/pf/plugins/PPOnline.rel"))!.equals(plugin(1).data)).toBe(true);
    const m = await manifest();
    expect(m.online).toMatchObject({
      version: ONLINE_CARD_VERSION,
      reference: onlineReferenceId(ref),
      converted: true,
    });
    expect(m.online!.summary).toMatch(/^2 stage entries the build's own, 2 Project\+'s; 1 stage slot files rewritten/);
    expect(m.size).toBeUndefined();
    expect(await fileHash(source)).toBe(sourceBefore);
    expect(await fileHash(stock)).toBe(stockBefore);

    const converted = await fileHash(image);
    expect((await install()).action).toBe("unchanged");
    expect(compared()).toBe(1);
    expect(asked).toHaveLength(1);
    expect(await fileHash(image)).toBe(converted);
    // A new plugin goes onto the converted copy.
    expect((await install({ plugin: plugin(2) })).action).toBe("replaced");
    expect((await manifest()).online?.converted).toBe(true);
    expect((await readOnCard(image, NIGHT))!.equals(stagePac({ collision: 2 }))).toBe(true);
    expect(compared()).toBe(1);
  });

  it("converts an existing copy in place, keeping what the game wrote to it", async () => {
    await makeCard(source, customCardFiles());
    await install({ online: undefined });
    const vol = await Fat32Volume.open(image, { writable: true });
    await vol.writeFile("/Project+/rp/rp_261129_1200_00.bin", pattern(4000, 9));
    await vol.close();

    expect((await install()).action).toBe("converted");
    expect((await readOnCard(image, NIGHT))!.equals(stagePac({ collision: 2 }))).toBe(true);
    expect((await readOnCard(image, "/Project+/rp/rp_261129_1200_00.bin"))!.equals(pattern(4000, 9))).toBe(true);
    expect((await manifest()).online?.converted).toBe(true);
    expect((await install()).action).toBe("unchanged");
  });

  it("copies a converted copy again for another reference, and when the conversion is turned off", async () => {
    await makeCard(source, customCardFiles());
    await install();
    // Another release's reference: here one whose Battlefield_Night is the build's own.
    const other = await referenceOf(source, "v-other");
    expect((await install({}, other)).action).toBe("copied");
    expect((await readOnCard(image, NIGHT))!.equals(stagePac({ collision: 99 }))).toBe(true);
    expect((await manifest()).online?.reference).toBe(onlineReferenceId(other));

    await install();
    expect((await manifest()).online?.converted).toBe(true);
    expect((await install({ online: undefined })).action).toBe("copied");
    expect((await manifest()).online).toBeUndefined();
    expect((await readOnCard(image, NIGHT))!.equals(stagePac({ collision: 99 }))).toBe(true);
  });

  it("converts again when the player's card changes", async () => {
    await makeCard(source, stockCardFiles());
    await install();
    await makeCard(source, { ...customCardFiles(), "/other.bin": pattern(100, 1) });
    await fs.promises.utimes(source, new Date(), new Date(Date.now() + 5000));
    expect((await install()).action).toBe("copied");
    expect((await manifest()).online?.converted).toBe(true);
    expect(compared()).toBe(2);
  });

  it("fails before anything is copied or changed when Project+'s files cannot be got", async () => {
    await makeCard(source, customCardFiles());
    stockCard = null;
    await expect(install()).rejects.toThrow(OnlineCardError);
    await expect(install()).rejects.toThrow(/custom build of Project\+: 1 of its stage files load another layout/);
    expect(await fs.promises.readdir(out)).toEqual([]);

    // An existing copy (made before there was a conversion) and its manifest stay as they were.
    await install({ online: undefined });
    const before = [await fileHash(image), await fs.promises.readFile(path.join(out, "manifest.json"), "utf8")];
    await expect(install()).rejects.toThrow(OnlineCardError);
    expect([await fileHash(image), await fs.promises.readFile(path.join(out, "manifest.json"), "utf8")]).toEqual(
      before,
    );
  });

  it("fails when the card it is given for Project+'s files does not have them", async () => {
    await makeCard(source, customCardFiles());
    stockCard = path.join(root, "not-stock.raw");
    await makeCard(stockCard, { ...stockCardFiles(), [NIGHT]: pattern(64, 1) });
    await expect(install()).rejects.toThrow(/Project\+'s own stage files are needed/);
    expect((await fs.promises.readdir(out)).filter((f) => !f.endsWith(".tmp"))).toEqual([]);
  });

  it("makes the copy of a nearly full card larger by what the conversion adds", async () => {
    // Project+'s stage file is 600 KB larger than the build's here, and the build's card has 200 KB free.
    const big = Buffer.concat([stagePac({ collision: 2 }), pattern(600_000, 3)]);
    const bigStock = path.join(root, `big-stock-${n}.raw`);
    await makeCard(bigStock, { ...stockCardFiles(), [NIGHT]: big });
    const bigRef = await referenceOf(bigStock);
    stockCard = bigStock;
    await makeCard(source, customCardFiles());
    const vol = await Fat32Volume.open(source, { writable: true });
    await vol.writeFile("/filler.bin", Buffer.alloc(vol.freeClusters() * vol.clusterSize - 200_000));
    const freeBefore = vol.freeClusters() * vol.clusterSize;
    await vol.close();
    const sourceSize = (await fs.promises.stat(source)).size;

    expect((await install({}, bigRef)).action).toBe("copied");
    const size = (await fs.promises.stat(image)).size;
    expect(size).toBeGreaterThan(sourceSize + 590_000);
    expect(size).toBeLessThan(sourceSize + 3_000_000);
    expect((await manifest()).size).toBe(size);
    // A grown copy ends on the 512 KiB an SDHC card's capacity is counted in.
    expect(size % (512 * 1024)).toBe(0);
    expect((await readOnCard(image, NIGHT))!.equals(big)).toBe(true);
    expect(logs.some((m) => /had 0\.2 MB free and the conversion adds 0\.6 MB: made it/.test(m))).toBe(true);
    const copy = await Fat32Volume.open(image);
    expect(await copy.check()).toEqual([]);
    // The game has the room to write that it had on the card (less the plugin).
    expect(copy.freeClusters() * copy.clusterSize).toBeGreaterThan(freeBefore);
    await copy.close();
    expect((await fs.promises.stat(source)).size).toBe(sourceSize);

    // The larger copy is the copy: not taken for one that lost its end.
    expect((await install({}, bigRef)).action).toBe("unchanged");
    expect((await fs.promises.stat(image)).size).toBe(size);
    // One that did lose its end is copied and converted again.
    await fs.promises.truncate(image, sourceSize);
    expect((await install({}, bigRef)).action).toBe("copied");
    expect((await fs.promises.stat(image)).size).toBe(size);
  });

  it("while another Dolphin has the copy open: records Project+'s card without writing, refuses a custom build", async () => {
    await makeCard(source, stockCardFiles());
    await install({ online: undefined });
    const before = await fileHash(image);
    expect((await install({ inUse: true })).action).toBe("unchanged");
    expect((await manifest()).online?.converted).toBe(false);
    expect(await fileHash(image)).toBe(before);
    expect((await install({ inUse: true })).action).toBe("unchanged");

    await fs.promises.rm(out, { recursive: true });
    await makeCard(source, customCardFiles());
    await install({ online: undefined });
    const custom = await fileHash(image);
    await expect(install({ inUse: true })).rejects.toThrow(SdCardInUseError);
    await expect(install({ inUse: true })).rejects.toThrow(/custom build not yet converted/);
    expect(await fileHash(image)).toBe(custom);
    expect((await manifest()).online).toBeUndefined();
    // Converted once the other Dolphin closed, and then shared as it is.
    expect((await install()).action).toBe("converted");
    expect((await install({ inUse: true })).action).toBe("unchanged");
  });
});
