import { FatImage } from "@brawl_assets/fat32";
import { Fat32Volume } from "@brawl_assets/fat32_writer";
import { pattern } from "@brawl_assets/testing/fat_image";
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { OnlineCardPlan, OnlineReference, StageLoad } from "./online_card";
import {
  applyOnlineCard,
  brresSections,
  buildSlotFile,
  codeMenuLines,
  hasStockFiles,
  isEmptyPlan,
  lz77Decompress,
  OnlineCardError,
  OnlineCardFullError,
  onlineReferenceId,
  parseSlotFile,
  parseStageParam,
  planNeedsBytes,
  planOnlineCard,
  PPLUS_ONLINE_REFERENCE,
  readOnlineReference,
  stageLayout,
  stageVerdict,
  withStockCodeMenuValues,
} from "./online_card";
import { PPLUS_RELEASE } from "./pplus_release";
import {
  arc,
  brres,
  codeMenu,
  customCardFiles,
  lz77Compress,
  makeCard,
  P,
  slotFile,
  stagePac,
  stageParam,
  stageSwitch,
  STOCK_MENU,
  stockCardFiles,
} from "./testing/stage_files";

const sha = (data: Buffer, algorithm = "sha256") => createHash(algorithm).update(data).digest("hex");

describe("stage slot files", () => {
  it("reads the alternates sorted by button mask, the last of a mask listed twice", () => {
    const file = slotFile([
      [0x10, "Night"],
      [0, "Base"],
      [0x10, "Night2"],
    ]);
    expect(parseSlotFile(file)).toEqual([
      [0, "Base"],
      [0x10, "Night2"],
    ]);
  });

  it("writes what it reads", () => {
    const entries: [number, string][] = [
      [0, "Battlefield"],
      [0x4000, "Battlefield_Z"],
    ];
    const file = buildSlotFile(entries);
    expect(file.equals(slotFile(entries))).toBe(true);
    expect(parseSlotFile(file)).toEqual(entries);
  });

  it("gives up on a file cut short", () => {
    const file = slotFile([[0, "Base"]]);
    expect(parseSlotFile(file.subarray(0, 10))).toBeNull();
    expect(parseSlotFile(file.subarray(0, file.length - 1))).toBeNull();
    expect(parseSlotFile(Buffer.alloc(3))).toBeNull();
  });
});

describe("stage info files", () => {
  it("reads the stage file's and the module's names and the flags", () => {
    const a = parseStageParam(stageParam({ pac: "Final", module: "st_final.rel", flags: 2 }))!;
    expect(a.pac).toBe("Final");
    expect(a.module).toBe("st_final.rel");
    expect(a.flags).toHaveLength(32);
    // The song list's name is not part of what is compared.
    const b = parseStageParam(stageParam({ pac: "Final", module: "st_final.rel", flags: 2, tracklist: "Other" }))!;
    expect(b).toEqual(a);
    expect(parseStageParam(stageParam({ pac: "Final", module: "st_final.rel", flags: 3 }))!.flags).not.toBe(a.flags);
  });

  it("gives up on a file cut short", () => {
    expect(parseStageParam(Buffer.alloc(0x20))).toBeNull();
  });
});

describe("LZ77", () => {
  // Random bytes, a long run (the 0x11 type's three- and four-byte lengths) and a repeat.
  const data = Buffer.concat([pattern(300, 1), Buffer.alloc(5000, 0x41), pattern(300, 1), Buffer.from("abcabcabcabc")]);

  it.each([
    ["0x10", 0x10],
    ["0x11", 0x11],
  ] as const)("unpacks type %s", (_, type) => {
    const packed = lz77Compress(data, type);
    expect(packed.length).toBeLessThan(data.length);
    expect(lz77Decompress(packed)!.equals(data)).toBe(true);
  });

  it("unpacks every length form of type 0x11: two, three and four bytes", () => {
    const runs = Buffer.concat([Buffer.alloc(0x400, 1), Buffer.alloc(0x40, 2), Buffer.alloc(8, 3)]);
    const packed = lz77Compress(runs, 0x11);
    // One literal and one copy per run: 1 + 4, 1 + 3 and 1 + 2 bytes, after the header and a flag byte.
    expect(packed.length).toBe(4 + 1 + 5 + 4 + 3);
    expect(lz77Decompress(packed)!.equals(runs)).toBe(true);
  });

  it("stops at a limit, to tell what a file is", () => {
    const packed = lz77Compress(Buffer.concat([Buffer.from("ARC\0"), data]), 0x11);
    expect(lz77Decompress(packed, 4)!.toString("latin1")).toBe("ARC\0");
  });

  it("reads a size above 16 MB from the four bytes after the header", () => {
    const packed = lz77Compress(data, 0x10);
    const long = Buffer.concat([Buffer.from([0x10, 0, 0, 0]), Buffer.alloc(4), packed.subarray(4)]);
    long.writeUInt32LE(data.length, 4);
    expect(lz77Decompress(long)!.equals(data)).toBe(true);
  });

  it("returns null for other data and for a file cut short", () => {
    expect(lz77Decompress(Buffer.from("ARC\0rest"))).toBeNull();
    const packed = lz77Compress(data, 0x11);
    expect(lz77Decompress(packed.subarray(0, packed.length - 3))).toBeNull();
    // A copy from before the start of the output.
    expect(lz77Decompress(Buffer.from([0x10, 8, 0, 0, 0x80, 0x00, 0x05]))).toBeNull();
  });
});

describe("BRRES and stage files", () => {
  it("digests a BRRES's sub-files by type, in the file's order", () => {
    const a = pattern(100, 1);
    const b = pattern(50, 2);
    const t = pattern(70, 3);
    const file = brres([
      { type: "MDL0", data: a },
      { type: "TEX0", data: t },
      { type: "MDL0", data: b },
    ]);
    const sub = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.write(type, 0, "latin1");
      head.writeUInt32BE(8 + data.length, 4);
      return Buffer.concat([head, data]);
    };
    const parts = brresSections(file);
    expect([...parts.keys()].sort()).toEqual(["MDL0", "TEX0"]);
    expect(parts.get("MDL0")).toBe(sha(Buffer.concat([sub("MDL0", a), sub("MDL0", b)]), "sha1"));
    expect(parts.get("TEX0")).toBe(sha(sub("TEX0", t), "sha1"));
    expect(brresSections(file.subarray(0, 0x20)).size).toBe(0);
  });

  it("finds the layout parts through compressed and nested archives", () => {
    const base = stageLayout(stagePac({ collision: 1 }));
    // Another look (models, textures, animations): the same layout.
    expect(stageLayout(stagePac({ collision: 1, look: 5 }))).toEqual(base);
    const collision = stageLayout(stagePac({ collision: 2 }));
    expect(collision.collision).not.toBe(base.collision);
    expect({ ...collision, collision: base.collision }).toEqual(base);
    const attributes = stageLayout(stagePac({ collision: 1, attributes: 4 }));
    expect(attributes.attributes).not.toBe(base.attributes);
    expect({ ...attributes, attributes: base.attributes }).toEqual(base);
    const positions = stageLayout(stagePac({ collision: 1, positions: 4 }));
    expect(positions.positions).not.toBe(base.positions);
    expect({ ...positions, positions: base.positions }).toEqual(base);
  });

  it("reads collisions inside a compressed inner archive, and type 0x10 too", () => {
    const collisions = { type: 1, index: 2, data: pattern(300, 1) };
    const plain = stageLayout(arc([{ type: 5, index: 0, data: arc([collisions]) }]));
    for (const type of [0x10, 0x11] as const) {
      const packed = arc([{ type: 5, index: 0, data: lz77Compress(arc([collisions]), type) }]);
      expect(stageLayout(packed)).toEqual(plain);
    }
    expect(plain.collision).not.toBe(stageLayout(arc([])).collision);
    // Not an archive at all: no parts, as an empty one.
    expect(stageLayout(pattern(200, 1))).toEqual(stageLayout(arc([])));
  });
});

describe("stageVerdict", () => {
  const layout = { collision: "c", attributes: "a", positions: "p" };
  const param = { pac: "Final", module: "st_final.rel", flags: "00" };
  const stock: StageLoad = { param, pac: { ...layout, sha256: "1" }, module: "m" };

  it("same files are the same, another file with the layout is a reskin", () => {
    expect(stageVerdict(stock, stock)).toEqual({ kind: "same", why: [] });
    const skin = { ...stock, param: { ...param, pac: "Final_Skin" }, pac: { ...layout, sha256: "2" } };
    expect(stageVerdict(stock, skin)).toEqual({ kind: "reskin", why: [] });
  });

  it.each([
    ["collision", { ...stock, pac: { ...layout, sha256: "2", collision: "x" } }],
    ["attributes", { ...stock, pac: { ...layout, sha256: "2", attributes: "x" } }],
    ["positions", { ...stock, pac: { ...layout, sha256: "2", positions: "x" } }],
    ["module", { ...stock, module: "x" }],
    ["module", { ...stock, module: null }],
    ["stage info flags", { ...stock, param: { ...param, flags: "01" } }],
  ] as [string, StageLoad][])("another %s is another layout", (why, build) => {
    expect(stageVerdict(stock, build)).toEqual({ kind: "different", why: [why] });
  });

  it("names every difference", () => {
    const build = { param: { ...param, flags: "01" }, pac: { ...layout, sha256: "2", collision: "x" }, module: "x" };
    expect(stageVerdict(stock, build).why).toEqual(["module", "stage info flags", "collision"]);
  });

  it("a missing file, or a stage file where Project+ plays the disc's, is never the build's own", () => {
    const disc: StageLoad = { param, pac: null, module: "m" };
    expect(stageVerdict(stock, { param: null, pac: null, module: null }).kind).toBe("different");
    expect(stageVerdict(stock, disc).why).toEqual(["stage file missing"]);
    expect(stageVerdict(disc, stock).kind).toBe("different");
    expect(stageVerdict(disc, disc).why).toEqual(["no stage file (the disc's)"]);
  });
});

describe("the Code Menu", () => {
  const lines = [
    { text: "Comment", value: 0, type: 3 },
    { text: "Hitlag Multiplier:", value: 0x3eaaaaab, type: 2 },
    { text: "P1 Character Select:", value: 5 },
    { text: "Tag Costumes:", value: 1, defaultValue: 0, type: 0 },
    { text: "Tag Costumes:", value: 2, type: 0 },
  ];

  it("walks the value lines of the page, without comments and the character select lines", () => {
    const menu = codeMenu(lines);
    const found = codeMenuLines(menu);
    expect(found.map((l) => [l.text, l.value, l.defaultValue])).toEqual([
      ["Hitlag Multiplier:", 0x3eaaaaab, 0x3eaaaaab],
      ["Tag Costumes:", 1, 0],
      ["Tag Costumes:", 2, 2],
    ]);
    expect(menu.readUInt32BE(found[0].offset + 8)).toBe(0x3eaaaaab);
  });

  it("reads a menu longer than Project+'s to its end, and stops at what is not a line", () => {
    const long = codeMenu([...lines, ...Array.from({ length: 300 }, (_, i) => ({ text: `Line ${i}:`, value: i }))]);
    expect(long.length).toBeGreaterThan(0x2520);
    expect(codeMenuLines(long)).toHaveLength(303);
    expect(codeMenuLines(codeMenu(lines, { trailingBytes: 0x40 }))).toHaveLength(3);
    expect(codeMenuLines(Buffer.alloc(4))).toEqual([]);
    expect(codeMenuLines(Buffer.alloc(0x100))).toEqual([]);
  });

  it("gives the lines Project+ has Project+'s value and default, the n-th of a text the n-th's", () => {
    const menu = codeMenu([
      { text: "Hitlag Multiplier:", value: 0x3eaaaa9f, type: 2 },
      { text: "My Own Line:", value: 9 },
      { text: "Tag Costumes:", value: 0, type: 0 },
      { text: "Tag Costumes:", value: 2, defaultValue: 1, type: 0 },
      { text: "Tag Costumes:", value: 3, type: 0 },
    ]);
    const stock = codeMenuLines(codeMenu(lines)).map((l): [string, number] => [l.text, l.value]);
    const result = withStockCodeMenuValues(menu, stock)!;
    expect(result.changed).toEqual(["Hitlag Multiplier:", "Tag Costumes:", "Tag Costumes:"]);
    expect(codeMenuLines(result.data).map((l) => [l.text, l.value, l.defaultValue])).toEqual([
      ["Hitlag Multiplier:", 0x3eaaaaab, 0x3eaaaaab],
      ["My Own Line:", 9, 9],
      ["Tag Costumes:", 1, 1],
      ["Tag Costumes:", 2, 2],
      // Project+ has two of them: a third is the build's own.
      ["Tag Costumes:", 3, 3],
    ]);
    expect(result.data.length).toBe(menu.length);
    // Nothing to change: no file.
    expect(withStockCodeMenuValues(result.data, stock)).toBeNull();
    expect(menu.readUInt32BE(codeMenuLines(menu)[0].offset + 8)).toBe(0x3eaaaa9f);
  });
});

describe("the shipped reference", () => {
  it("is of the release the launcher plays", () => {
    expect(PPLUS_ONLINE_REFERENCE.release).toBe(PPLUS_RELEASE.version);
    expect(Object.keys(PPLUS_ONLINE_REFERENCE.slots).length).toBeGreaterThan(40);
    expect(PPLUS_ONLINE_REFERENCE.menus["dnet.cmnu"].length).toBeGreaterThan(40);
  });

  it("names every file its stage slots load", () => {
    for (const slot of Object.values(PPLUS_ONLINE_REFERENCE.slots)) {
      for (const [, name] of slot.entries) {
        expect(PPLUS_ONLINE_REFERENCE.stages[name.toLowerCase()], name).toBeDefined();
      }
    }
  });
});

describe("planOnlineCard and applyOnlineCard", () => {
  let dir: string;
  let stock: string;
  let ref: OnlineReference;
  let n = 0;

  const plan = async (card: string, reference = ref): Promise<OnlineCardPlan> => {
    const image = await FatImage.open(card);
    try {
      return await planOnlineCard(image, reference);
    } finally {
      await image.close();
    }
  };
  const read = async (card: string, file: string): Promise<Buffer | null> => {
    const image = await FatImage.open(card);
    try {
      return (await image.exists(file)) ? await image.readFile(file) : null;
    } finally {
      await image.close();
    }
  };
  const fileHash = async (file: string) => sha(await fs.promises.readFile(file));
  const newCard = async (files: Record<string, Buffer>) => {
    const file = path.join(dir, `card-${n++}.raw`);
    await makeCard(file, files);
    return file;
  };

  beforeAll(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "online-card-"));
    stock = await newCard(stockCardFiles());
    const image = await FatImage.open(stock);
    ref = await readOnlineReference(image, "v-test");
    await image.close();
  });

  afterAll(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it("makes a reference of names and digests from Project+'s card", () => {
    expect(Object.keys(ref.slots)).toEqual(["01", "02", "03"]);
    expect(ref.slots["01"].entries).toEqual([
      [0, "Battlefield"],
      [0x10, "Battlefield_Night"],
    ]);
    expect(ref.stages.final).toMatchObject({ pac: "Final", module: "st_final.rel" });
    expect(Object.keys(ref.pacs).sort()).toEqual(["BATTLEFIELD", "BATTLEFIELD_NIGHT", "FINAL"]);
    expect(ref.pacs.FINAL).toMatchObject(stageLayout(stagePac({ collision: 3, positions: 3 })));
    expect(Object.keys(ref.modules).sort()).toEqual(["st_bf.rel", "st_disc.rel", "st_final.rel"]);
    expect(ref.menus["data.cmnu"]).toEqual(STOCK_MENU.map((l) => [l.text, l.value]));
    expect(onlineReferenceId(ref)).toMatch(/^v-test-[0-9a-f]{16}$/);
    expect(onlineReferenceId({ ...ref, release: "v-other" })).not.toBe(onlineReferenceId(ref));
  });

  it("finds nothing to change on Project+'s own card, and writes nothing", async () => {
    const card = await newCard(stockCardFiles());
    const before = await fileHash(card);
    const p = await plan(card);
    expect(isEmptyPlan(p)).toBe(true);
    expect(p.kept + p.replaced).toBe(4);
    await applyOnlineCard(card, p, null);
    expect(await fileHash(card)).toBe(before);
  });

  it("leaves a card alone whose only differences are files Project+ does not load", async () => {
    const card = await newCard({
      ...stockCardFiles(),
      [`${P}/pf/stage/stageslot/0A.asl`]: slotFile([[0, "Mine"]]),
      [`${P}/pf/stage/stageinfo/Mine.param`]: stageParam({ pac: "Mine", module: "st_bf.rel" }),
      [`${P}/pf/stage/melee/STGMINE.pac`]: stagePac({ collision: 50 }),
      [`${P}/pf/fighter/fox/FitFox00.pac`]: pattern(900, 5),
    });
    expect(isEmptyPlan(await plan(card))).toBe(true);
  });

  it("plans a custom build: skins kept, other layouts and buttons replaced, the menu and the stage builder", async () => {
    const card = await newCard(customCardFiles());
    const before = await fileHash(card);
    const p = await plan(card);
    expect(await fileHash(card)).toBe(before);
    expect(p.kept).toBe(2);
    expect(p.replaced).toBe(2);
    expect(p.slots).toEqual(["01"]);
    expect(p.writes.map((w) => w.path)).toEqual([`${P}/pf/stage/stageslot/01.asl`, `${P}/pf/menu3/data.cmnu`]);
    expect(parseSlotFile(p.writes[0].data)).toEqual([
      [0, "Battlefield_Skin"],
      [0x10, "Battlefield_Night"],
    ]);
    expect(p.menuLines).toEqual({ "data.cmnu": ["Hitlag Multiplier:"] });
    expect(p.stockFiles).toEqual([
      {
        path: `${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`,
        size: stagePac({ collision: 2 }).length,
        sha256: sha(stagePac({ collision: 2 })),
      },
    ]);
    expect(p.removes).toEqual([`${P}/pf/stage/melee/STGDISC.pac`, `${P}/st/st_0001.bin`]);
    // The stage file, the slot file, the menu, and the two deleted files.
    expect(p.freedSizes).toHaveLength(5);
    expect(planNeedsBytes(p, 512)).toBeLessThan(0);
  });

  it("converts a copy of it, and the converted card then agrees with Project+", async () => {
    const files = customCardFiles();
    const card = await newCard(files);
    const p = await plan(card);
    await applyOnlineCard(card, p, stock);
    expect((await read(card, `${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`))!.equals(stagePac({ collision: 2 }))).toBe(
      true,
    );
    expect(await read(card, `${P}/pf/stage/melee/STGDISC.pac`)).toBeNull();
    expect(await read(card, `${P}/st/st_0001.bin`)).toBeNull();
    expect(parseSlotFile((await read(card, `${P}/pf/stage/stageslot/01.asl`))!)).toEqual([
      [0, "Battlefield_Skin"],
      [0x10, "Battlefield_Night"],
    ]);
    const menu = codeMenuLines((await read(card, `${P}/pf/menu3/data.cmnu`))!);
    expect(menu.map((l) => [l.text, l.value])).toEqual([
      ["Hitlag Multiplier:", 0x3eaaaaab],
      ["My Setting:", 7],
      ["Autosave Replays:", 0],
      ["Stage List:", 2],
    ]);
    // What the build has of its own is as it was.
    for (const own of [
      `${P}/pf/stage/melee/STGBATTLEFIELD_SKIN.pac`,
      `${P}/pf/stage/melee/STGBATTLEFIELD_MINE.pac`,
      `${P}/pf/stage/melee/STGMINE.pac`,
      `${P}/pf/stage/stageslot/0A.asl`,
      `${P}/pf/stage/stageinfo/Battlefield_Skin.param`,
      `${P}/pf/menu3/dnet.cmnu`,
      `${P}/RSBE01.GCT`,
    ]) {
      expect((await read(card, own))!.equals(files[own]), own).toBe(true);
    }
    const vol = await Fat32Volume.open(card);
    expect(await vol.check()).toEqual([]);
    await vol.close();
    expect(isEmptyPlan(await plan(card))).toBe(true);
  });

  it("gives a build's file of a name Project+ lacks the netplay menu's values", async () => {
    const files = stockCardFiles();
    const card = await newCard({
      ...files,
      [`${P}/pf/menu3/data.cmnu`]: codeMenu(STOCK_MENU.map((l) => ({ ...l, value: 5 }))),
    });
    const { [`${P}/pf/menu3/data.cmnu`]: _, ...withoutOffline } = files;
    const other = await newCard(withoutOffline);
    const image = await FatImage.open(other);
    const netplayOnly = await readOnlineReference(image, "v-test");
    await image.close();
    // Against its own file: the offline menu's values. Without one: the netplay menu's.
    const own = (await plan(card)).writes[0].data;
    const fallback = (await plan(card, netplayOnly)).writes[0].data;
    expect(codeMenuLines(own).map((l) => l.value)).toEqual([0x3eaaaaab, 0, 2]);
    expect(codeMenuLines(fallback).map((l) => l.value)).toEqual([0x3eaaaaab, 1, 2]);
  });

  it("writes Project+'s stage info file and module where they differ, and its slot file where the build has none", async () => {
    const files = stockCardFiles();
    delete files[`${P}/pf/stage/stageslot/02.asl`];
    const card = await newCard({
      ...files,
      [`${P}/pf/stage/stageinfo/Battlefield.param`]: stageParam({ pac: "Battlefield", module: "st_bf.rel", flags: 8 }),
      [`${P}/pf/module/st_final.rel`]: pattern(500, 77),
    });
    const p = await plan(card);
    expect(p.stockFiles.map((f) => f.path).sort()).toEqual([
      `${P}/pf/module/st_final.rel`,
      `${P}/pf/stage/stageinfo/Battlefield.param`,
    ]);
    expect(p.writes.map((w) => w.path)).toEqual([`${P}/pf/stage/stageslot/02.asl`]);
    await applyOnlineCard(card, p, stock);
    expect(isEmptyPlan(await plan(card))).toBe(true);
  });

  it("keeps a skin's own stage file when the entry becomes Project+'s for another reason", async () => {
    // The build's Final has Project+'s layout in another look, but its stage info flags differ.
    const skin = stagePac({ collision: 3, positions: 3, look: 4 });
    const card = await newCard({
      ...stockCardFiles(),
      [`${P}/pf/stage/stageinfo/Final.param`]: stageParam({ pac: "Final", module: "st_final.rel", flags: 6 }),
      [`${P}/pf/stage/melee/STGFINAL.pac`]: skin,
    });
    const p = await plan(card);
    expect(p.stockFiles.map((f) => f.path)).toEqual([`${P}/pf/stage/stageinfo/Final.param`]);
    await applyOnlineCard(card, p, stock);
    expect((await read(card, `${P}/pf/stage/melee/STGFINAL.pac`))!.equals(skin)).toBe(true);
  });

  it("checks a kept entry again after its file became Project+'s for another entry", async () => {
    // The build's file named Final has Battlefield's layout, and stage 01's base loads it: that
    // matches Project+'s Battlefield, so the entry is the build's own at first. Stage 02 loads the
    // same file where Project+ loads its Final, so Project+'s Final is written over it, and 01's
    // base would then load Final's layout: it has to become Project+'s too.
    const card = await newCard({
      ...stockCardFiles(),
      [`${P}/pf/stage/stageslot/01.asl`]: slotFile([
        [0, "Final"],
        [0x10, "Battlefield_Night"],
      ]),
      [`${P}/pf/stage/stageinfo/Final.param`]: stageParam({ pac: "Final", module: "st_bf.rel" }),
      [`${P}/pf/stage/melee/STGFINAL.pac`]: stagePac({ collision: 1, look: 2 }),
    });
    const p = await plan(card);
    expect(p.kept).toBe(1);
    expect(p.replaced).toBe(3);
    expect(parseSlotFile(p.writes[0].data)).toEqual([
      [0, "Battlefield"],
      [0x10, "Battlefield_Night"],
    ]);
    expect(p.stockFiles.map((f) => f.path).sort()).toEqual([
      `${P}/pf/stage/melee/STGFINAL.pac`,
      `${P}/pf/stage/stageinfo/Final.param`,
    ]);
    await applyOnlineCard(card, p, stock);
    expect(isEmptyPlan(await plan(card))).toBe(true);
  });

  describe("the stage select", () => {
    const SWITCH = `${P}/pf/stage/switch`;
    const LISTS = `${P}/pf/stage/stagelist`;
    const ART = `${P}/pf/menu2/sc_selmap.pac`;

    it("keeps Project+'s presets and sub-lists in the reference, not its art", () => {
      expect(Object.keys(ref.switches).sort()).toEqual(["Switch00.rss", "Switch01.rss", "SwitchFF.rss"]);
      expect(Buffer.from(ref.switches["Switch01.rss"], "hex").equals(stageSwitch({ pages: 1 }))).toBe(true);
      expect(Object.keys(ref.stageLists).sort()).toEqual(["01_R/st_00_Night.bin", "02_L/st_00_Final.bin"]);
      expect(JSON.stringify(ref)).not.toContain("sc_selmap");
    });

    it("gives every preset Project+'s pages with the build's own art table, and makes the sub-lists Project+'s", async () => {
      const files = stockCardFiles();
      delete files[`${SWITCH}/SwitchFF.rss`];
      delete files[`${LISTS}/02_L/st_00_Final.bin`];
      const ownArt = pattern(4000, 51);
      const card = await newCard({
        ...files,
        [`${SWITCH}/Switch00.rss`]: stageSwitch({ pages: 5, art: 5 }),
        // Other pages only: the art table is Project+'s already.
        [`${SWITCH}/Switch01.rss`]: stageSwitch({ pages: 6 }),
        // A preset only the build has gets the pages of Project+'s default.
        [`${SWITCH}/Switch0A.rss`]: stageSwitch({ pages: 7, art: 7 }),
        [`${SWITCH}/.Stagelists.txt`]: Buffer.from("notes"),
        [ART]: ownArt,
        [`${LISTS}/01_R/st_00_Night.bin`]: pattern(600, 52),
        [`${LISTS}/01_R/st_01_Mine.bin`]: pattern(600, 53),
        [`${LISTS}/05_L/st_00_Mine.bin`]: pattern(600, 54),
        [`${LISTS}/05_L/st_01_Mine.bin`]: pattern(600, 55),
      });
      const p = await plan(card);
      expect(p.presets).toEqual(["Switch00.rss", "Switch01.rss", "Switch0A.rss", "SwitchFF.rss"]);
      expect(p.stageLists).toEqual({ written: 2, deleted: 3 });
      // The stage select's art is never one of Project+'s files to write.
      expect(p.stockFiles.map((f) => f.path).sort()).toEqual([
        `${LISTS}/01_R/st_00_Night.bin`,
        `${LISTS}/02_L/st_00_Final.bin`,
      ]);
      expect(p.removes.sort()).toEqual([
        `${LISTS}/01_R/st_01_Mine.bin`,
        `${LISTS}/05_L/st_00_Mine.bin`,
        `${LISTS}/05_L/st_01_Mine.bin`,
      ]);
      expect(p.removeDirs).toEqual([`${LISTS}/05_L`]);
      expect(p.kept).toBe(3);

      await applyOnlineCard(card, p, stock);
      for (const [name, data] of [
        ["Switch00.rss", stageSwitch({ art: 5 })],
        ["Switch01.rss", stageSwitch({ pages: 1 })],
        ["Switch0A.rss", stageSwitch({ art: 7 })],
        // Added: Project+'s pages, the art table of the build's default preset.
        ["SwitchFF.rss", stageSwitch({ art: 5 })],
      ] as const) {
        expect((await read(card, `${SWITCH}/${name}`))!.equals(data), name).toBe(true);
      }
      expect((await read(card, `${SWITCH}/.Stagelists.txt`))!.toString()).toBe("notes");
      expect((await read(card, ART))!.equals(ownArt)).toBe(true);
      const image = await FatImage.open(card);
      expect((await image.readdir(LISTS)).map((e) => e.name).sort()).toEqual(["01_R", "02_L"]);
      expect((await image.readdir(`${LISTS}/01_R`)).map((e) => e.name)).toEqual(["st_00_Night.bin"]);
      expect((await image.readFile(`${LISTS}/01_R/st_00_Night.bin`)).equals(pattern(600, 42))).toBe(true);
      await image.close();
      const vol = await Fat32Volume.open(card);
      expect(await vol.check()).toEqual([]);
      await vol.close();
      expect(isEmptyPlan(await plan(card))).toBe(true);
    });

    it("leaves a preset alone that differs from Project+'s only in the art table", async () => {
      const card = await newCard({
        ...stockCardFiles(),
        [`${SWITCH}/Switch00.rss`]: stageSwitch({ art: 3 }),
        [`${SWITCH}/SwitchFF.rss`]: stageSwitch({ art: 4 }),
        [ART]: pattern(4000, 51),
      });
      expect(isEmptyPlan(await plan(card))).toBe(true);
    });

    it("adds Project+'s whole presets to a card without a default one, or with one of another size", async () => {
      const files = stockCardFiles();
      delete files[`${SWITCH}/Switch00.rss`];
      delete files[`${SWITCH}/SwitchFF.rss`];
      const none = await plan(await newCard(files));
      expect(none.presets).toEqual(["Switch00.rss", "SwitchFF.rss"]);
      expect(none.writes.map((w) => w.data.equals(stageSwitch()))).toEqual([true, true]);
      const short = await plan(await newCard({ ...files, [`${SWITCH}/Switch00.rss`]: pattern(300, 1) }));
      expect(short.presets).toEqual(["Switch00.rss", "SwitchFF.rss"]);
      expect(short.writes.map((w) => w.data.equals(stageSwitch()))).toEqual([true, true]);
    });
  });

  it("refuses before writing when the stock card lacks a file or has another one", async () => {
    const card = await newCard(customCardFiles());
    const before = await fileHash(card);
    const p = await plan(card);
    const wrong = await newCard({
      ...stockCardFiles(),
      [`${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`]: pattern(64, 1),
    });
    expect(await hasStockFiles(stock, p.stockFiles)).toBe(true);
    expect(await hasStockFiles(wrong, p.stockFiles)).toBe(false);
    expect(await hasStockFiles(path.join(dir, "missing.raw"), p.stockFiles)).toBe(false);
    await expect(applyOnlineCard(card, p, wrong)).rejects.toThrow(OnlineCardError);
    await expect(applyOnlineCard(card, p, null)).rejects.toThrow(/Project\+'s own stage files/);
    expect(await fileHash(card)).toBe(before);
  });

  it("refuses before writing when the copy has no room", async () => {
    const big = Buffer.concat([stagePac({ collision: 2 }), pattern(600_000, 3)]);
    const roomy = await newCard({ ...stockCardFiles(), [`${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`]: big });
    const image = await FatImage.open(roomy);
    const bigRef = await readOnlineReference(image, "v-test");
    await image.close();
    const card = await newCard(customCardFiles());
    // Fill the card until less than the stage file's size is free.
    const vol = await Fat32Volume.open(card, { writable: true });
    await vol.writeFile("/filler.bin", Buffer.alloc(vol.freeClusters() * vol.clusterSize - 300_000));
    await vol.close();
    const before = await fileHash(card);
    const p = await plan(card, bigRef);
    expect(planNeedsBytes(p, 512)).toBeGreaterThan(300_000);
    const failure = await applyOnlineCard(card, p, roomy).catch((err) => err);
    expect(failure).toBeInstanceOf(OnlineCardFullError);
    expect(failure.message).toMatch(/SD card has 0 MB free.*needs 1 MB/);
    expect(await fileHash(card)).toBe(before);
  });
});
