// Synthetic Brawl stage and Code Menu files for tests of online_card.ts: just enough of each
// format for the parsers, with made-up contents. Nothing here is game data.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { Fat32Volume } from "@brawl_assets/fat32_writer";
import { makeEmptyFat32Image, pattern } from "@brawl_assets/testing/fat_image";

/** Compresses with Nintendo's LZ77, type 0x10 or the extended 0x11 (greedy, for small inputs). */
export function lz77Compress(data: Buffer, type: 0x10 | 0x11): Buffer {
  const maxLength = type === 0x10 ? 18 : 0x10110;
  const out: number[] = [type, data.length & 0xff, (data.length >> 8) & 0xff, (data.length >> 16) & 0xff];
  let i = 0;
  while (i < data.length) {
    const flagAt = out.length;
    out.push(0);
    for (let bit = 0x80; bit !== 0 && i < data.length; bit >>= 1) {
      let best = 0;
      let bestDistance = 0;
      for (let distance = 1; distance <= Math.min(i, 0x1000); distance++) {
        let n = 0;
        while (n < maxLength && i + n < data.length && data[i + n - distance] === data[i + n]) {
          n++;
        }
        if (n > best) {
          best = n;
          bestDistance = distance;
        }
      }
      if (best < 3) {
        out.push(data[i++]);
        continue;
      }
      out[flagAt] |= bit;
      const d = bestDistance - 1;
      if (type === 0x10) {
        out.push(((best - 3) << 4) | (d >> 8), d & 0xff);
      } else if (best <= 0x10) {
        out.push(((best - 1) << 4) | (d >> 8), d & 0xff);
      } else if (best <= 0x110) {
        const v = best - 0x11;
        out.push(v >> 4, ((v & 0xf) << 4) | (d >> 8), d & 0xff);
      } else {
        const v = best - 0x111;
        out.push(0x10 | (v >> 12), (v >> 4) & 0xff, ((v & 0xf) << 4) | (d >> 8), d & 0xff);
      }
      i += best;
    }
  }
  return Buffer.from(out);
}

/** A BRRES file: per type ("MDL0", "TEX0"...) a group of sub-files, each the type, its size and `data`. */
export function brres(files: { type: string; data: Buffer }[]): Buffer {
  const types = [...new Set(files.map((f) => f.type))];
  const groupSize = (entries: number) => 8 + 16 * (entries + 1);
  const rootGroup = 0x18;
  let at = rootGroup + groupSize(types.length);
  const typeGroups = types.map((type) => {
    const offset = at;
    at += groupSize(files.filter((f) => f.type === type).length);
    return offset;
  });
  const subFiles = files.map((f) => {
    const offset = at;
    at += 8 + f.data.length;
    return offset;
  });
  const out = Buffer.alloc(at);
  out.write("bres", 0, "latin1");
  out.writeUInt16BE(0x10, 0x0c);
  out.write("root", 0x10, "latin1");
  out.writeUInt32BE(at - 0x10, 0x14);
  const writeGroup = (offset: number, targets: number[]) => {
    out.writeUInt32BE(groupSize(targets.length), offset);
    out.writeUInt32BE(targets.length, offset + 4);
    targets.forEach((target, k) => out.writeUInt32BE(target - offset, offset + 8 + 16 * (k + 1) + 12));
  };
  writeGroup(rootGroup, typeGroups);
  types.forEach((type, t) =>
    writeGroup(
      typeGroups[t],
      files.flatMap((f, i) => (f.type === type ? [subFiles[i]] : [])),
    ),
  );
  files.forEach((f, i) => {
    out.write(f.type, subFiles[i], "latin1");
    out.writeUInt32BE(8 + f.data.length, subFiles[i] + 4);
    f.data.copy(out, subFiles[i] + 8);
  });
  return out;
}

/** An ARC archive: a 0x40-byte header, then per file a 0x20-byte header (type, index, size) and its data, padded. */
export function arc(files: { type: number; index: number; data: Buffer }[]): Buffer {
  const head = Buffer.alloc(0x40);
  head.write("ARC", 0, "latin1");
  head.writeUInt16BE(files.length, 6);
  const parts = [head];
  for (const f of files) {
    const entry = Buffer.alloc(0x20 + ((f.data.length + 0x1f) & ~0x1f));
    entry.writeUInt16BE(f.type, 0);
    entry.writeUInt16BE(f.index, 2);
    entry.writeUInt32BE(f.data.length, 4);
    f.data.copy(entry, 0x20);
    parts.push(entry);
  }
  return Buffer.concat(parts);
}

export type StageSeeds = { collision: number; attributes?: number; positions?: number; look?: number };

/**
 * A stage file shaped like Brawl's: collisions (type 1, index 2), surface attributes ("SCLA"), a
 * compressed positions model (type 2, index 100) and a compressed inner archive with the models
 * and textures. Each part's bytes come from its seed: two files with the same seed have the same
 * part.
 */
export function stagePac(seeds: StageSeeds): Buffer {
  const look = seeds.look ?? 1;
  return arc([
    { type: 1, index: 2, data: pattern(300, 1000 + seeds.collision) },
    { type: 3, index: 0, data: Buffer.concat([Buffer.from("SCLA"), pattern(60, 2000 + (seeds.attributes ?? 0))]) },
    {
      type: 2,
      index: 100,
      data: lz77Compress(
        brres([
          { type: "MDL0", data: pattern(200, 3000 + (seeds.positions ?? 0)) },
          { type: "CHR0", data: pattern(80, 4000 + look) },
        ]),
        0x11,
      ),
    },
    {
      type: 5,
      index: 0,
      data: lz77Compress(
        arc([
          {
            type: 2,
            index: 0,
            data: brres([
              { type: "MDL0", data: pattern(400, 5000 + look) },
              { type: "TEX0", data: pattern(900, 6000 + look) },
            ]),
          },
        ]),
        0x11,
      ),
    },
  ]);
}

/** A stage info file: flags at 0x0C, then the song list's, the stage file's and the module's names. */
export function stageParam(opts: { pac: string; module: string; flags?: number; tracklist?: string }): Buffer {
  const strings = [opts.tracklist ?? "Songs", opts.pac, opts.module].map((s) => Buffer.from(`${s}\0`, "latin1"));
  const head = Buffer.alloc(0x24);
  head.writeUInt32BE(0x24, 4);
  pattern(0x10, 7000 + (opts.flags ?? 0)).copy(head, 0x0c);
  head.writeUInt32BE(strings[0].length, 0x1c);
  head.writeUInt32BE(strings[0].length + strings[1].length, 0x20);
  return Buffer.concat([head, ...strings]);
}

/**
 * A stage select preset (800 bytes): the switch bits, hazard toggles and pages up to 0x104 from
 * one seed, the stage slots' art table after it from another.
 */
export function stageSwitch(seeds: { pages?: number; art?: number } = {}): Buffer {
  return Buffer.concat([pattern(0x104, 8000 + (seeds.pages ?? 0)), pattern(800 - 0x104, 9000 + (seeds.art ?? 0))]);
}

export type MenuLine = {
  text: string;
  value: number;
  defaultValue?: number;
  /** 0: a selection, 1: an integer, 2: a float; 3 and up: a line without a value (a comment, a sub menu). */
  type?: number;
};

const CODE_MENU_BASE = 0x804e0000;

/** A Code Menu file with one page: the header's pointer to it, the page's header, then its lines. */
export function codeMenu(lines: MenuLine[], opts: { trailingBytes?: number } = {}): Buffer {
  const head = Buffer.alloc(8 + 0x14);
  head.writeUInt32BE(CODE_MENU_BASE + 8, 4);
  const parts = [head];
  for (const line of lines) {
    const type = line.type ?? 1;
    const text = Buffer.from(type <= 2 ? `${line.text}%d\0` : `${line.text}\0`, "latin1");
    const entry = Buffer.alloc((0x20 + text.length + 3) & ~3);
    entry.writeUInt16BE(entry.length, 0);
    entry[2] = type;
    entry[6] = 0x20;
    entry.writeUInt32BE(line.value, 8);
    entry.writeUInt32BE(line.defaultValue ?? line.value, 0x10);
    entry.writeUInt32BE(type === 0 ? CODE_MENU_BASE + 8 : 0, 0x18);
    text.copy(entry, 0x20);
    parts.push(entry);
  }
  parts.push(Buffer.alloc(opts.trailingBytes ?? 0));
  return Buffer.concat(parts);
}

/** A FAT32 card image at `file` with `files` on it (paths with their directories). */
export async function makeCard(
  file: string,
  files: Record<string, Buffer>,
  opts: { clusters?: number; sectorsPerCluster?: number } = {},
): Promise<void> {
  await makeEmptyFat32Image(file, opts);
  const vol = await Fat32Volume.open(file, { writable: true });
  try {
    for (const [p, data] of Object.entries(files)) {
      await vol.writeFile(p, data);
    }
  } finally {
    await vol.close();
  }
}

export const P = "/Project+";

/**
 * A small "Project+" card: three stage kinds. 01 has a base and one alternate, each with its own
 * stage file; 02 has one stage; 03 is played from the disc (no stage file on the card).
 */
export function stockCardFiles(): Record<string, Buffer> {
  return {
    [`${P}/pf/stage/stageslot/01.asl`]: slot([
      [0, "Battlefield"],
      [0x10, "Battlefield_Night"],
    ]),
    [`${P}/pf/stage/stageslot/02.asl`]: slot([[0, "Final"]]),
    [`${P}/pf/stage/stageslot/03.asl`]: slot([[0, "Disc"]]),
    [`${P}/pf/stage/stageslot/Stageslot IDs.txt`]: Buffer.from("01 Battlefield\n"),
    [`${P}/pf/stage/stageinfo/Battlefield.param`]: stageParam({ pac: "Battlefield", module: "st_bf.rel" }),
    [`${P}/pf/stage/stageinfo/Battlefield_Night.param`]: stageParam({ pac: "Battlefield_Night", module: "st_bf.rel" }),
    [`${P}/pf/stage/stageinfo/Final.param`]: stageParam({ pac: "Final", module: "st_final.rel", flags: 2 }),
    [`${P}/pf/stage/stageinfo/Disc.param`]: stageParam({ pac: "Disc", module: "st_disc.rel", flags: 3 }),
    [`${P}/pf/stage/melee/STGBATTLEFIELD.pac`]: stagePac({ collision: 1 }),
    [`${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`]: stagePac({ collision: 2 }),
    [`${P}/pf/stage/melee/STGFINAL.pac`]: stagePac({ collision: 3, positions: 3 }),
    [`${P}/pf/module/st_bf.rel`]: pattern(500, 21),
    [`${P}/pf/module/st_final.rel`]: pattern(500, 22),
    [`${P}/pf/module/st_disc.rel`]: pattern(500, 23),
    [`${P}/pf/menu3/data.cmnu`]: codeMenu(STOCK_MENU),
    [`${P}/pf/menu3/dnet.cmnu`]: codeMenu(
      STOCK_MENU.map((l) => (l.text === "Autosave Replays:" ? { ...l, value: 1 } : l)),
    ),
    [`${P}/NETPLAY.GCT`]: Buffer.from("netplay codes"),
    [`${P}/pf/stage/switch/Switch00.rss`]: stageSwitch(),
    [`${P}/pf/stage/switch/Switch01.rss`]: stageSwitch({ pages: 1 }),
    [`${P}/pf/stage/switch/SwitchFF.rss`]: stageSwitch(),
    [`${P}/pf/menu2/sc_selmap.pac`]: pattern(3000, 41),
    [`${P}/pf/stage/stagelist/01_R/st_00_Night.bin`]: pattern(600, 42),
    [`${P}/pf/stage/stagelist/02_L/st_00_Final.bin`]: pattern(600, 43),
  };
}

export const STOCK_MENU: MenuLine[] = [
  { text: "Hitlag Multiplier:", value: 0x3eaaaaab, type: 2 },
  { text: "Autosave Replays:", value: 0, type: 0 },
  { text: "Stage List:", value: 2 },
];

function slot(entries: [number, string][]): Buffer {
  const table = Buffer.alloc(4 * entries.length);
  const names: Buffer[] = [];
  let offset = 0;
  entries.forEach(([mask, name], i) => {
    table.writeUInt16BE(mask, 4 * i);
    table.writeUInt16BE(offset, 4 * i + 2);
    names.push(Buffer.from(`${name}\0`, "latin1"));
    offset += name.length + 1;
  });
  const head = Buffer.from("ASLS\0\0\0\0", "latin1");
  head.writeUInt16BE(entries.length, 4);
  head.writeUInt16BE(8 + table.length, 6);
  return Buffer.concat([head, table, ...names]);
}
export { slot as slotFile };

/**
 * A custom build of that card. Stage 01's base is a skin (its own stage info and stage file, the
 * same layout), its alternate has other collisions under Project+'s name, and it has an alternate
 * of its own; 02 is Project+'s; 03 comes with a stage file where Project+ plays the disc's; 0A is
 * a stage only the build has. One Code Menu value differs, there is a stage builder stage, and
 * the card has no netplay codes.
 */
export function customCardFiles(): Record<string, Buffer> {
  const files = stockCardFiles();
  delete files[`${P}/NETPLAY.GCT`];
  return {
    ...files,
    [`${P}/RSBE01.GCT`]: Buffer.from("offline codes"),
    [`${P}/pf/stage/stageslot/01.asl`]: slot([
      [0, "Battlefield_Skin"],
      [0x10, "Battlefield_Night"],
      [0x20, "Battlefield_Mine"],
    ]),
    [`${P}/pf/stage/stageslot/0A.asl`]: slot([[0, "Mine"]]),
    [`${P}/pf/stage/stageinfo/Battlefield_Skin.param`]: stageParam({
      pac: "Battlefield_Skin",
      module: "st_bf.rel",
      tracklist: "MySongs",
    }),
    [`${P}/pf/stage/stageinfo/Battlefield_Mine.param`]: stageParam({ pac: "Battlefield_Mine", module: "st_bf.rel" }),
    [`${P}/pf/stage/stageinfo/Mine.param`]: stageParam({ pac: "Mine", module: "st_bf.rel", flags: 9 }),
    [`${P}/pf/stage/melee/STGBATTLEFIELD_SKIN.pac`]: stagePac({ collision: 1, look: 9 }),
    [`${P}/pf/stage/melee/STGBATTLEFIELD_NIGHT.pac`]: stagePac({ collision: 99 }),
    [`${P}/pf/stage/melee/STGBATTLEFIELD_MINE.pac`]: stagePac({ collision: 98 }),
    [`${P}/pf/stage/melee/STGMINE.pac`]: stagePac({ collision: 97 }),
    [`${P}/pf/stage/melee/STGDISC.pac`]: stagePac({ collision: 96 }),
    [`${P}/pf/menu3/data.cmnu`]: codeMenu([
      { text: "Hitlag Multiplier:", value: 0x3eaaaa9f, type: 2 },
      { text: "My Setting:", value: 7 },
      { text: "Autosave Replays:", value: 0, type: 0 },
      { text: "Stage List:", value: 2 },
    ]),
    [`${P}/st/st_0001.bin`]: pattern(700, 31),
  };
}
