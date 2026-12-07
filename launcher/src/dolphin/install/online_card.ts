// Makes a custom build's SD card the card it plays online with. A tournament build or a player's
// own build of Project+ gives the same stage and button other files than Project+ does, and the
// match setup compares only the stage's number and the button: two cards that load different
// collisions for it desync from the first frame. So the launcher's copy of the card (sd_card.ts,
// never the player's own) is changed until it agrees with Project+ on what decides a match:
//
// - Every stage Project+ has loads, under every button Project+ has, Project+'s layout: the
//   build's own files where they are the same or only look different (a stage skin), Project+'s
//   files otherwise. Buttons only the build has are left out; stages only the build has are left
//   alone.
// - The stage select is Project+'s: its presets (which stages its pages offer, the hazard
//   toggles, the random stage switch) and its L/R sub-lists. Its art, and the presets' table
//   that indexes it, stay the build's own.
// - Every Code Menu setting Project+ has holds Project+'s value.
// - The stage builder folder is emptied.
//
// What Project+ loads is known from a reference made once from the release's card
// (pplus_online_reference.json, online_card_cli.ts): digests and names only, so a card is compared
// without a second card on the PC. Project+'s own files are needed only for a card that loads
// another layout somewhere, and are then read from a card of the release (`stockCard`), each
// checked against the reference's sha256.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { FatImage } from "@brawl_assets/fat32";
import { Fat32Volume } from "@brawl_assets/fat32_writer";
import { createHash } from "crypto";

import REFERENCE from "./pplus_online_reference.json";

/**
 * Bumped when the conversion would change a card it already converted: every copy is then
 * converted again (sd_card.ts keeps it in the copy's manifest).
 */
export const ONLINE_CARD_VERSION = 3;

const PROJECT_PLUS = "/Project+";
export const STAGE_SLOT_DIR = `${PROJECT_PLUS}/pf/stage/stageslot`;
export const STAGE_INFO_DIR = `${PROJECT_PLUS}/pf/stage/stageinfo`;
export const STAGE_FILE_DIR = `${PROJECT_PLUS}/pf/stage/melee`;
export const MODULE_DIR = `${PROJECT_PLUS}/pf/module`;
export const CODE_MENU_DIR = `${PROJECT_PLUS}/pf/menu3`;
export const STAGE_BUILDER_DIR = `${PROJECT_PLUS}/st`;
/**
 * The stage select's presets, `SwitchXX.rss`: the block the game loads for the random stage
 * switch, each stage's hazard toggle, the stage select's pages (which stage slots they offer) and,
 * from STAGE_ART_TABLE_OFFSET on, each stage slot's place in the stage select's art
 * (`pf/menu2/sc_selmap.pac`, which is never changed: a build's stage select code needs its own). `Switch00`
 * is the default, the netplay codes read `SwitchFF`, and the others are the player's to switch to.
 */
export const STAGE_SWITCH_DIR = `${PROJECT_PLUS}/pf/stage/switch`;
const STAGE_SWITCH_NAME = /^Switch[0-9A-F]{2}\.rss$/i;
const STAGE_SWITCH_DEFAULT = "Switch00.rss";
export const STAGE_ART_TABLE_OFFSET = 0x104;
/** The L/R sub-lists of the stage select: a folder per stage slot and button, with the 0x4000 / 0x8000 alternates' entries. */
export const STAGE_LIST_DIR = `${PROJECT_PLUS}/pf/stage/stagelist`;
/** The Code Menu's files: the one offline play saves to and the netplay one. */
export const CODE_MENU_FILES = ["data.cmnu", "dnet.cmnu"] as const;
/** The file whose values a Code Menu file the reference does not have is given. */
const CODE_MENU_FALLBACK = "dnet.cmnu";

export class OnlineCardError extends Error {}

/** The copy has no room for Project+'s files. Thrown before anything is written. */
export class OnlineCardFullError extends OnlineCardError {
  constructor(readonly needBytes: number, readonly freeBytes: number) {
    super(
      `The SD card has ${mb(freeBytes)} MB free, and making it play online with Project+'s stages needs ` +
        `${mb(needBytes)} MB. Free some space on the card (unused stages or costumes), then try again.`,
    );
  }
}

const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(0);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// ------------------------------------------------------------------ stage slot files (.asl)

/** A stage slot's alternates: the buttons held at the stage select and the stage info file each loads. */
export type SlotEntry = [mask: number, name: string];

/**
 * Reads a stage slot file: "ASLS", the count, the names' offset, then per alternate its button
 * mask and its name's offset. Sorted by mask; of a mask listed twice the last is kept. Null when
 * the file is cut short.
 */
export function parseSlotFile(d: Buffer): SlotEntry[] | null {
  if (d.length < 8) {
    return null;
  }
  const count = d.readUInt16BE(4);
  const names = d.readUInt16BE(6);
  const byMask = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    const at = 8 + 4 * i;
    if (at + 4 > d.length) {
      return null;
    }
    const start = names + d.readUInt16BE(at + 2);
    const end = d.indexOf(0, start);
    if (start >= d.length || end < 0) {
      return null;
    }
    byMask.set(d.readUInt16BE(at), d.toString("latin1", start, end));
  }
  return [...byMask.entries()].sort((a, b) => a[0] - b[0]);
}

export function buildSlotFile(entries: SlotEntry[]): Buffer {
  const table = Buffer.alloc(4 * entries.length);
  const names: Buffer[] = [];
  let offset = 0;
  entries.forEach(([mask, name], i) => {
    table.writeUInt16BE(mask, 4 * i);
    table.writeUInt16BE(offset, 4 * i + 2);
    const text = Buffer.from(`${name}\0`, "latin1");
    names.push(text);
    offset += text.length;
  });
  const head = Buffer.alloc(8);
  head.write("ASLS", 0, "latin1");
  head.writeUInt16BE(entries.length, 4);
  head.writeUInt16BE(8 + table.length, 6);
  return Buffer.concat([head, table, ...names]);
}

const sameEntries = (a: SlotEntry[], b: SlotEntry[]) =>
  a.length === b.length && a.every(([mask, name], i) => mask === b[i][0] && name === b[i][1]);

// ------------------------------------------------------------------ stage info files (.param)

export type StageParam = {
  /** The stage file it loads: `pf/stage/melee/STG<PAC>.pac`. */
  pac: string;
  /** The stage's module in `pf/module`. */
  module: string;
  /**
   * Bytes 0x0C-0x1C in hex: the stage's flags, colours and sound banks. Everything but the song
   * list's name and where the strings are.
   */
  flags: string;
};

/** Reads a stage info file; null when it is cut short. */
export function parseStageParam(d: Buffer): StageParam | null {
  if (d.length < 0x24) {
    return null;
  }
  const strings = d.readUInt32BE(4);
  const text = (offset: number) => {
    if (offset === 0xffffffff || strings + offset >= d.length) {
      return "";
    }
    const end = d.indexOf(0, strings + offset);
    return d.toString("latin1", strings + offset, end < 0 ? d.length : end);
  };
  return { pac: text(d.readUInt32BE(0x1c)), module: text(d.readUInt32BE(0x20)), flags: d.toString("hex", 0x0c, 0x1c) };
}

// ------------------------------------------------------------------ stage files (.pac)

/**
 * Nintendo's LZ77: type 0x10, or the extended 0x11 the stage files' inner archives use. Null when
 * `d` is not one or is cut short. With `limit`, stops after that many bytes (to see what a file
 * is by its first bytes).
 */
export function lz77Decompress(d: Buffer, limit = Infinity): Buffer | null {
  if (d.length < 4 || (d[0] !== 0x10 && d[0] !== 0x11)) {
    return null;
  }
  const extended = d[0] === 0x11;
  let size = d.readUIntLE(1, 3);
  let i = 4;
  if (size === 0) {
    if (d.length < 8) {
      return null;
    }
    size = d.readUInt32LE(4);
    i = 8;
  }
  const want = Math.min(size, limit);
  const out = Buffer.alloc(want);
  let n = 0;
  while (n < want) {
    if (i >= d.length) {
      return null;
    }
    const flags = d[i++];
    for (let bit = 0x80; bit !== 0 && n < want; bit >>= 1) {
      if (!(flags & bit)) {
        if (i >= d.length) {
          return null;
        }
        out[n++] = d[i++];
        continue;
      }
      let length: number;
      let distance: number;
      if (i + 1 >= d.length) {
        return null;
      }
      if (!extended) {
        length = (d[i] >> 4) + 3;
        distance = (((d[i] & 0xf) << 8) | d[i + 1]) + 1;
        i += 2;
      } else {
        const kind = d[i] >> 4;
        if (kind === 0) {
          if (i + 2 >= d.length) {
            return null;
          }
          length = (((d[i] & 0xf) << 4) | (d[i + 1] >> 4)) + 0x11;
          distance = (((d[i + 1] & 0xf) << 8) | d[i + 2]) + 1;
          i += 3;
        } else if (kind === 1) {
          if (i + 3 >= d.length) {
            return null;
          }
          length = (((d[i] & 0xf) << 12) | (d[i + 1] << 4) | (d[i + 2] >> 4)) + 0x111;
          distance = (((d[i + 2] & 0xf) << 8) | d[i + 3]) + 1;
          i += 4;
        } else {
          length = kind + 1;
          distance = (((d[i] & 0xf) << 8) | d[i + 1]) + 1;
          i += 2;
        }
      }
      if (distance > n) {
        return null;
      }
      // Byte by byte: a run longer than its distance repeats what it has just written.
      for (let k = 0; k < length && n < want; k++, n++) {
        out[n] = out[n - distance];
      }
    }
  }
  return out;
}

const isAlphanumeric = (d: Buffer) => d.length > 0 && d.every((c) => /[0-9A-Za-z]/.test(String.fromCharCode(c)));

/**
 * A BRRES file's sub-files by type ("MDL0", "CHR0"...), each type's sha1 over its sub-files in
 * the order of the file's index groups: the root group names a group per type, and each of those
 * its sub-files.
 */
export function brresSections(d: Buffer): Map<string, string> {
  const parts = new Map<string, ReturnType<typeof createHash>>();
  const seen = new Set<number>();
  const group = (offset: number, depth: number) => {
    if (offset + 8 > d.length) {
      return;
    }
    const count = Math.min(d.readUInt32BE(offset + 4), 4096);
    for (let k = 1; k <= count; k++) {
      const entry = offset + 8 + 16 * k;
      if (entry + 16 > d.length) {
        return;
      }
      const data = offset + d.readUInt32BE(entry + 12);
      if (data + 8 > d.length || seen.has(data)) {
        continue;
      }
      seen.add(data);
      if (depth === 0) {
        group(data, 1);
        continue;
      }
      const magic = d.subarray(data, data + 4);
      if (isAlphanumeric(magic)) {
        const type = magic.toString("latin1");
        const hash = parts.get(type) ?? createHash("sha1");
        parts.set(type, hash);
        hash.update(d.subarray(data, data + d.readUInt32BE(data + 4)));
      }
    }
  };
  if (d.length >= 0x10) {
    group(d.readUInt16BE(0x0c) + 8, 0);
  }
  return new Map([...parts.entries()].map(([type, hash]) => [type, hash.digest("hex")]));
}

/**
 * What of a stage file decides a match: its collisions (the archive's file of type 1, index 2),
 * its surface attributes (an "SCLA" file) and its positions model (the BRRES of type 2, index
 * 100: blast zones, spawn points, the camera's limits), each as a digest. Textures, models and
 * animations are how the stage looks and are not read.
 */
export type StageLayout = { collision: string; attributes: string; positions: string };
export const LAYOUT_PARTS = ["collision", "attributes", "positions"] as const;

const BRRES_LOOKS = new Set(["TEX0", "PLT0", "CHR0", "VIS0"]);

function foldArchive(d: Buffer, parts: Record<keyof StageLayout, ReturnType<typeof createHash>>, depth: number) {
  if (d.length < 8 || d.toString("latin1", 0, 3) !== "ARC") {
    return;
  }
  const count = d.readUInt16BE(6);
  let o = 0x40;
  for (let k = 0; k < count && o + 0x20 <= d.length; k++) {
    const type = d.readUInt16BE(o);
    const index = d.readUInt16BE(o + 2);
    const size = d.readUInt32BE(o + 4);
    const stored = d.subarray(o + 0x20, o + 0x20 + size);
    o += 0x20 + ((size + 0x1f) & ~0x1f);
    // What the file is shows in its first bytes: most are models and textures, which are not
    // unpacked any further. A compressed file that does not unpack is taken as it is stored.
    const packed = stored[0] === 0x10 || stored[0] === 0x11;
    const peek = packed ? lz77Decompress(stored, 4) : null;
    const wanted = (magic: string) => {
      const archive = magic.startsWith("ARC") && depth < 3;
      const brres = !archive && magic === "bres";
      const collision = !archive && !brres && type === 1 && index === 2;
      return {
        archive,
        collision,
        attributes: !archive && !brres && !collision && magic === "SCLA",
        positions: brres && type === 2 && index === 100,
      };
    };
    let body = stored;
    let is = wanted((peek ?? stored.subarray(0, 4)).toString("latin1"));
    if (peek && (is.archive || is.collision || is.attributes || is.positions)) {
      const unpacked = lz77Decompress(stored);
      if (unpacked && unpacked.length > 0) {
        body = unpacked;
      } else {
        is = wanted(stored.toString("latin1", 0, 4));
      }
    }
    const { archive, collision, attributes, positions } = is;
    if (!archive && !collision && !attributes && !positions) {
      continue;
    }
    if (archive) {
      foldArchive(body, parts, depth + 1);
    } else if (positions) {
      for (const [kind, digest] of [...brresSections(body).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (!BRRES_LOOKS.has(kind)) {
          parts.positions.update(`${type}:${index}:${kind}:${digest}`);
        }
      }
    } else {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(type, 0);
      head.writeUInt16BE(index, 2);
      parts[collision ? "collision" : "attributes"].update(head).update(body);
    }
  }
}

/** A stage file's layout parts (see StageLayout), through its nested and compressed archives. */
export function stageLayout(pac: Buffer): StageLayout {
  const parts = { collision: createHash("sha1"), attributes: createHash("sha1"), positions: createHash("sha1") };
  foldArchive(pac, parts, 0);
  return {
    collision: parts.collision.digest("hex"),
    attributes: parts.attributes.digest("hex"),
    positions: parts.positions.digest("hex"),
  };
}

// ------------------------------------------------------------------ the verdict

/** What a card loads for one stage info name. */
export type StageLoad = {
  /** Null: the card has no (readable) stage info file of that name. */
  param: StageParam | null;
  /** Null: no such stage file on the card (the game then plays the disc's). */
  pac: (StageLayout & { sha256: string }) | null;
  /** The module file's sha256; null when the card has none. */
  module: string | null;
};

export type StageVerdict = {
  /**
   * `same`: the same files. `reskin`: other files with Project+'s layout. `different`: something
   * that decides a match differs or is missing (`why`).
   */
  kind: "same" | "reskin" | "different";
  why: string[];
};

/**
 * Sets what a build loads for a stage (`build`) against what Project+ loads for it (`stock`).
 * A stage played from the disc on either card is never the build's own: the entry is then
 * Project+'s by name, which costs nothing when the two cards agree.
 */
export function stageVerdict(stock: StageLoad, build: StageLoad): StageVerdict {
  const different = (...why: string[]): StageVerdict => ({ kind: "different", why });
  if (!build.param) {
    return different("no stage info file");
  }
  if (!build.pac) {
    return different(stock.pac ? "stage file missing" : "no stage file (the disc's)");
  }
  if (!stock.pac || !stock.param) {
    return different("its own stage file (Project+: the disc's)");
  }
  const why: string[] = [];
  if (stock.module !== build.module) {
    why.push("module");
  }
  if (stock.param.flags !== build.param.flags) {
    why.push("stage info flags");
  }
  const stockPac = stock.pac;
  const buildPac = build.pac;
  why.push(...LAYOUT_PARTS.filter((part) => stockPac[part] !== buildPac[part]));
  if (why.length > 0) {
    return { kind: "different", why };
  }
  return { kind: stockPac.sha256 === buildPac.sha256 ? "same" : "reskin", why };
}

// ------------------------------------------------------------------ the Code Menu

/** Where P+'s Code Menu file is loaded in the game's memory: its page and option pointers are addresses there. */
const CODE_MENU_BASE = 0x804e0000;

export type CodeMenuLine = {
  offset: number;
  /** The line's text up to its value's "%" format ("Hitlag Multiplier:"). */
  text: string;
  /** The value, at +8, and the default the menu's reset gives it, at +0x10. */
  value: number;
  defaultValue: number;
};

function codeMenuLineAt(m: Buffer, o: number): Omit<CodeMenuLine, "offset"> | null {
  if (o + 0x20 > m.length) {
    return null;
  }
  const size = m.readUInt16BE(o);
  const type = m[o + 2];
  const text = m[o + 6];
  if (size & 3 || size < 0x20 || size > 0x400 || o + size > m.length) {
    return null;
  }
  if (type > 2 || text < 0x1c || text >= size) {
    return null;
  }
  // A selection's options are a pointer into the file; an integer's or a float's text is at 0x20.
  const options = m.readUInt32BE(o + 0x18);
  if (type === 0 ? options < CODE_MENU_BASE || options >= CODE_MENU_BASE + m.length : text !== 0x20) {
    return null;
  }
  const t = m.subarray(o + text, o + size);
  const percent = t.indexOf(0x25);
  if (percent < 0 || !/^[A-Za-z]/.test(String.fromCharCode(t[0]))) {
    return null;
  }
  if (t.subarray(0, percent).some((c) => c < 0x20 || c >= 0x7f)) {
    return null;
  }
  return {
    text: t.toString("latin1", 0, percent),
    value: m.readUInt32BE(o + 8),
    defaultValue: m.readUInt32BE(o + 0x10),
  };
}

/**
 * A Code Menu file's value lines, by walking its pages from the header's main page pointer: a
 * build's menu can be longer than Project+'s. The per-player "Character Select" lines are not
 * settings and are left out.
 */
export function codeMenuLines(m: Buffer): CodeMenuLine[] {
  const out: CodeMenuLine[] = [];
  if (m.length < 8) {
    return out;
  }
  let o = m.readUInt32BE(4) - CODE_MENU_BASE;
  if (o < 0) {
    return out;
  }
  while (o + 0x20 <= m.length) {
    // A page's header (0x14 bytes) starts with a zero where a line has its size.
    if (m.readUInt16BE(o) === 0) {
      o += 0x14;
    }
    if (o + 8 > m.length) {
      break;
    }
    const size = m.readUInt16BE(o);
    const type = m[o + 2];
    if (size < 8 || size & 3 || type > 8) {
      break;
    }
    const line = type <= 2 ? codeMenuLineAt(m, o) : null;
    if (line && !line.text.includes("Character Select")) {
      out.push({ offset: o, ...line });
    }
    o += size;
  }
  return out;
}

/** A Code Menu file's settings as the reference keeps them: text and value, in the file's order. */
export type CodeMenuValues = [text: string, value: number][];

/**
 * Gives every line of `menu` that Project+'s menu has Project+'s value, as its value and as its
 * default. Lines are matched by text, the n-th of a text with the n-th (each player's own lines
 * repeat). Returns the changed file and the lines changed, or null when none was.
 */
export function withStockCodeMenuValues(
  menu: Buffer,
  stock: CodeMenuValues,
): { data: Buffer; changed: string[] } | null {
  const values = new Map<string, number[]>();
  for (const [text, value] of stock) {
    values.set(text, [...(values.get(text) ?? []), value]);
  }
  const data = Buffer.from(menu);
  const seen = new Map<string, number>();
  const changed: string[] = [];
  for (const line of codeMenuLines(menu)) {
    const n = seen.get(line.text) ?? 0;
    seen.set(line.text, n + 1);
    const value = values.get(line.text)?.[n];
    if (value !== undefined && (line.value !== value || line.defaultValue !== value)) {
      data.writeUInt32BE(value, line.offset + 8);
      data.writeUInt32BE(value, line.offset + 0x10);
      changed.push(line.text.trim());
    }
  }
  return changed.length > 0 ? { data, changed } : null;
}

// ------------------------------------------------------------------ the reference

type FileDigest = { size: number; sha256: string };

/**
 * What Project+'s card loads for every stage and holds in its Code Menu: names and digests, no
 * game data. Made from the release's card by `readOnlineReference` (online_card_cli.ts writes
 * pplus_online_reference.json).
 */
export type OnlineReference = {
  v: 1;
  /** P+'s release tag. */
  release: string;
  /** Stage slot files by kind (the file's two hex digits, upper case). */
  slots: Record<string, FileDigest & { entries: SlotEntry[] }>;
  /** Stage info files by name, lower case. */
  stages: Record<string, FileDigest & StageParam>;
  /** Stage files by the name in `STG<NAME>.pac`, upper case. */
  pacs: Record<string, FileDigest & StageLayout>;
  /** Stage modules by file name, lower case. */
  modules: Record<string, FileDigest>;
  /** Code Menu files by name. */
  menus: Record<string, CodeMenuValues>;
  /** The stage select's presets by file name ("Switch00.rss"), their 800 bytes in hex. */
  switches: Record<string, string>;
  /** The stage select's sub-list files by path under STAGE_LIST_DIR ("01_R/00.bin"). */
  stageLists: Record<string, FileDigest>;
};

/**
 * The reference of the Project+ release the launcher plays (pplus_release.ts). Made again with
 * online_card_cli.ts when the launcher moves to another release.
 */
export const PPLUS_ONLINE_REFERENCE = REFERENCE as unknown as OnlineReference;

/** Identifies a reference in a copy's manifest: another reference converts every copy again. */
export function onlineReferenceId(ref: OnlineReference): string {
  return `${ref.release}-${sha256(Buffer.from(JSON.stringify(ref))).slice(0, 16)}`;
}

const slotPath = (kind: string) => `${STAGE_SLOT_DIR}/${kind}.asl`;
const paramPath = (name: string) => `${STAGE_INFO_DIR}/${name}.param`;
const pacPath = (pac: string) => `${STAGE_FILE_DIR}/STG${pac.toUpperCase()}.pac`;
const modulePath = (module: string) => `${MODULE_DIR}/${module}`;

async function readOrNull(card: FatImage, file: string): Promise<Buffer | null> {
  const entry = await card.stat(file);
  return entry && !entry.isDirectory ? card.readFile(file) : null;
}

async function listFiles(card: FatImage, dir: string): Promise<{ name: string; size: number }[]> {
  const entry = await card.stat(dir);
  if (!entry || !entry.isDirectory) {
    return [];
  }
  return (await card.readdir(dir)).filter((e) => !e.isDirectory).map((e) => ({ name: e.name, size: e.size }));
}

/** The files of `dir` and of the folders in it (one level, as the stage lists are), and those folders. */
async function listTree(card: FatImage, dir: string): Promise<{ path: string; size: number; folder: string | null }[]> {
  const entry = await card.stat(dir);
  if (!entry || !entry.isDirectory) {
    return [];
  }
  const out: { path: string; size: number; folder: string | null }[] = [];
  for (const e of await card.readdir(dir)) {
    if (!e.isDirectory) {
      out.push({ path: e.name, size: e.size, folder: null });
      continue;
    }
    for (const file of await listFiles(card, `${dir}/${e.name}`)) {
      out.push({ path: `${e.name}/${file.name}`, size: file.size, folder: e.name });
    }
  }
  return out;
}

/** Makes the reference from a card of `release` as Project+ ships it. */
export async function readOnlineReference(card: FatImage, release: string): Promise<OnlineReference> {
  const ref: OnlineReference = {
    v: 1,
    release,
    slots: {},
    stages: {},
    pacs: {},
    modules: {},
    menus: {},
    switches: {},
    stageLists: {},
  };
  const digest = (data: Buffer): FileDigest => ({ size: data.length, sha256: sha256(data) });
  const slotFiles = (await listFiles(card, STAGE_SLOT_DIR))
    .map((f) => /^([0-9a-f]{2})\.asl$/i.exec(f.name)?.[1].toUpperCase())
    .filter((kind): kind is string => kind !== undefined)
    .sort();
  for (const kind of slotFiles) {
    const data = await card.readFile(slotPath(kind));
    const entries = parseSlotFile(data);
    if (!entries) {
      throw new OnlineCardError(`${slotPath(kind)} of the Project+ ${release} card is not a stage slot file.`);
    }
    ref.slots[kind] = { ...digest(data), entries };
    for (const [, name] of entries) {
      const paramData = ref.stages[name.toLowerCase()] ? null : await readOrNull(card, paramPath(name));
      const param = paramData && parseStageParam(paramData);
      if (!paramData || !param) {
        continue;
      }
      ref.stages[name.toLowerCase()] = { ...digest(paramData), ...param };
      const pac = param.pac.toUpperCase();
      const pacData = ref.pacs[pac] ? null : await readOrNull(card, pacPath(pac));
      if (pacData) {
        ref.pacs[pac] = { ...digest(pacData), ...stageLayout(pacData) };
      }
      const module = param.module.toLowerCase();
      const moduleData = !module || ref.modules[module] ? null : await readOrNull(card, modulePath(module));
      if (moduleData) {
        ref.modules[module] = digest(moduleData);
      }
    }
  }
  for (const file of CODE_MENU_FILES) {
    const data = await readOrNull(card, `${CODE_MENU_DIR}/${file}`);
    if (data) {
      ref.menus[file] = codeMenuLines(data).map((line) => [line.text, line.value]);
    }
  }
  for (const file of (await listFiles(card, STAGE_SWITCH_DIR)).filter((f) => STAGE_SWITCH_NAME.test(f.name))) {
    ref.switches[file.name] = (await card.readFile(`${STAGE_SWITCH_DIR}/${file.name}`)).toString("hex");
  }
  if (!ref.switches[STAGE_SWITCH_DEFAULT]) {
    throw new OnlineCardError(`The Project+ ${release} card has no ${STAGE_SWITCH_DIR}/${STAGE_SWITCH_DEFAULT}.`);
  }
  for (const file of await listTree(card, STAGE_LIST_DIR)) {
    ref.stageLists[file.path] = digest(await card.readFile(`${STAGE_LIST_DIR}/${file.path}`));
  }
  return ref;
}

function stockLoad(ref: OnlineReference, name: string): StageLoad {
  const stage = ref.stages[name.toLowerCase()];
  if (!stage) {
    return { param: null, pac: null, module: null };
  }
  return {
    param: stage,
    pac: ref.pacs[stage.pac.toUpperCase()] ?? null,
    module: ref.modules[stage.module.toLowerCase()]?.sha256 ?? null,
  };
}

// ------------------------------------------------------------------ the plan

/** One of Project+'s own files to put on the card, read from a card of the release. */
export type StockFile = { path: string; size: number; sha256: string };

export type OnlineCardPlan = {
  /** Files made here: rewritten stage slot files and Code Menu files. */
  writes: { path: string; data: Buffer }[];
  /** Project+'s own stage info files, stage files and modules, where the build's differ in layout. */
  stockFiles: StockFile[];
  /**
   * Files deleted: the build's stage file where Project+ plays the disc's, stage builder stages,
   * and stage select sub-lists Project+ does not have.
   */
  removes: string[];
  /** Folders deleted once `removes` emptied them: sub-list folders Project+ does not have. */
  removeDirs: string[];
  /** Sizes of the card's files that `writes`, `stockFiles` and `removes` replace or delete. */
  freedSizes: number[];
  /** Stage entries (a stage and a button Project+ has) left the build's own, and made Project+'s. */
  kept: number;
  replaced: number;
  /** The stage slot files rewritten, by kind. */
  slots: string[];
  /** The Code Menu lines given Project+'s value, by file. */
  menuLines: Record<string, string[]>;
  /** The stage select presets written (Project+'s pages and toggles, the build's art table), by file name. */
  presets: string[];
  /** Stage select sub-list files written and deleted. */
  stageLists: { written: number; deleted: number };
};

/** The card agrees with Project+ already: nothing to write. A card of the release itself always does. */
export function isEmptyPlan(plan: OnlineCardPlan): boolean {
  return plan.writes.length === 0 && plan.stockFiles.length === 0 && plan.removes.length === 0;
}

export function describePlan(plan: OnlineCardPlan): string {
  if (isEmptyPlan(plan)) {
    return `agrees with Project+ (${plan.kept + plan.replaced} stage entries)`;
  }
  const bytes = [...plan.writes.map((w) => w.data.length), ...plan.stockFiles.map((f) => f.size)].reduce(
    (sum, n) => sum + n,
    0,
  );
  const lines = Object.values(plan.menuLines).reduce((sum, l) => sum + l.length, 0);
  return (
    `${plan.kept} stage entries the build's own, ${plan.replaced} Project+'s; ` +
    `${plan.slots.length} stage slot files rewritten, ${plan.stockFiles.length} of Project+'s files, ` +
    `${lines} Code Menu values, ${plan.presets.length} stage select presets, ` +
    `sub-lists ${plan.stageLists.written} written and ${plan.stageLists.deleted} deleted; ` +
    `${plan.writes.length + plan.stockFiles.length} files written ` +
    `(${(bytes / 1024 / 1024).toFixed(1)} MB), ${plan.removes.length} deleted`
  );
}

/**
 * The card as the plan so far leaves it: files Project+'s own will overwrite read as Project+'s,
 * deleted ones as missing. A file is read and hashed once, and a stage file is parsed only when
 * it is not byte for byte Project+'s.
 */
class PlannedCard {
  private readonly stock = new Map<string, FileDigest>();
  private readonly removed = new Set<string>();
  private readonly digests = new Map<string, Promise<FileDigest | null>>();
  private readonly params = new Map<string, Promise<StageParam | null>>();
  private readonly layouts = new Map<string, StageLayout>();

  constructor(private readonly card: FatImage, private readonly ref: OnlineReference) {}

  /** The card's own file, whatever the plan does to it. */
  private own(file: string): Promise<FileDigest | null> {
    const key = file.toLowerCase();
    let digest = this.digests.get(key);
    if (!digest) {
      digest = readOrNull(this.card, file).then((data) => (data ? { size: data.length, sha256: sha256(data) } : null));
      this.digests.set(key, digest);
    }
    return digest;
  }

  async digest(file: string): Promise<FileDigest | null> {
    const key = file.toLowerCase();
    return this.removed.has(key) ? null : this.stock.get(key) ?? this.own(file);
  }

  /** The size of the card's own file when the plan replaces or deletes it. */
  async ownSize(file: string): Promise<number | null> {
    return (await this.card.stat(file))?.size ?? null;
  }

  takeStock(file: string, digest: FileDigest) {
    this.stock.set(file.toLowerCase(), { size: digest.size, sha256: digest.sha256 });
  }

  remove(file: string) {
    this.removed.add(file.toLowerCase());
  }

  private async param(name: string): Promise<StageParam | null> {
    const file = paramPath(name);
    const stock = this.ref.stages[name.toLowerCase()];
    const digest = await this.digest(file);
    if (!digest) {
      return null;
    }
    if (stock && stock.sha256 === digest.sha256) {
      return stock;
    }
    let parsed = this.params.get(name.toLowerCase());
    if (!parsed) {
      parsed = readOrNull(this.card, file).then((data) => (data ? parseStageParam(data) : null));
      this.params.set(name.toLowerCase(), parsed);
    }
    return parsed;
  }

  async layout(pac: string): Promise<(StageLayout & { sha256: string }) | null> {
    const file = pacPath(pac);
    const digest = await this.digest(file);
    if (!digest) {
      return null;
    }
    const stock = this.ref.pacs[pac.toUpperCase()];
    if (stock && stock.sha256 === digest.sha256) {
      return stock;
    }
    let layout = this.layouts.get(digest.sha256);
    if (!layout) {
      layout = stageLayout(await this.card.readFile(file));
      this.layouts.set(digest.sha256, layout);
    }
    return { ...layout, sha256: digest.sha256 };
  }

  async load(name: string): Promise<StageLoad> {
    const param = await this.param(name);
    if (!param) {
      return { param: null, pac: null, module: null };
    }
    const module = param.module ? await this.digest(modulePath(param.module)) : null;
    return { param, pac: await this.layout(param.pac), module: module?.sha256 ?? null };
  }

  stockFiles(): StockFile[] {
    return [...this.stock.entries()].map(([file, digest]) => ({ path: file, ...digest }));
  }

  removedFiles(): string[] {
    return [...this.removed];
  }
}

/**
 * Works out what to change on `card` (only read) so that it loads what Project+ loads. See the
 * top of the file. An entry the build keeps is checked again after other entries' files became
 * Project+'s, since two entries can share a stage info file or a stage file; the check repeats
 * until nothing changes.
 */
export async function planOnlineCard(card: FatImage, ref: OnlineReference): Promise<OnlineCardPlan> {
  const planned = new PlannedCard(card, ref);
  const kinds = Object.keys(ref.slots).sort();
  const slotData = new Map<string, Buffer | null>();
  const buildEntries = new Map<string, SlotEntry[]>();
  for (const kind of kinds) {
    const data = await readOrNull(card, slotPath(kind));
    slotData.set(kind, data);
    // A slot file that is Project+'s byte for byte is not parsed again.
    const same = data && data.length === ref.slots[kind].size && sha256(data) === ref.slots[kind].sha256;
    buildEntries.set(kind, same ? ref.slots[kind].entries : (data && parseSlotFile(data)) ?? []);
  }

  const paths = new Map<string, string>();
  const takeStock = async (file: string, stock: FileDigest | undefined) => {
    if (stock && (await planned.digest(file))?.sha256 !== stock.sha256) {
      planned.takeStock(file, stock);
      paths.set(file.toLowerCase(), file);
    }
  };
  /** Makes an entry Project+'s: its files become Project+'s where the build's differ in layout. */
  const replace = async (name: string) => {
    const stage = ref.stages[name.toLowerCase()];
    if (!stage) {
      return;
    }
    await takeStock(paramPath(name), stage);
    if (stage.module) {
      await takeStock(modulePath(stage.module), ref.modules[stage.module.toLowerCase()]);
    }
    const file = pacPath(stage.pac);
    const stock = ref.pacs[stage.pac.toUpperCase()];
    const mine = await planned.layout(stage.pac);
    if (!stock) {
      // Project+ plays the disc's stage file here: the build's own must not be loaded instead.
      if (mine) {
        planned.remove(file);
        paths.set(file.toLowerCase(), file);
      }
    } else if (!mine || LAYOUT_PARTS.some((part) => mine[part] !== stock[part])) {
      await takeStock(file, stock);
    }
  };

  const stockChosen = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const kind of kinds) {
      const build = new Map(buildEntries.get(kind));
      for (const [mask, name] of ref.slots[kind].entries) {
        const key = `${kind}:${mask}`;
        if (stockChosen.has(key)) {
          continue;
        }
        const own = build.get(mask);
        if (own === undefined || stageVerdict(stockLoad(ref, name), await planned.load(own)).kind === "different") {
          stockChosen.add(key);
          await replace(name);
          changed = true;
        }
      }
    }
  }

  const plan: OnlineCardPlan = {
    writes: [],
    stockFiles: planned.stockFiles().map((f) => ({ ...f, path: paths.get(f.path) ?? f.path })),
    removes: planned.removedFiles().map((f) => paths.get(f) ?? f),
    removeDirs: [],
    freedSizes: [],
    kept: 0,
    replaced: stockChosen.size,
    slots: [],
    menuLines: {},
    presets: [],
    stageLists: { written: 0, deleted: 0 },
  };
  for (const kind of kinds) {
    const build = new Map(buildEntries.get(kind));
    const entries = ref.slots[kind].entries.map(
      ([mask, name]): SlotEntry => [mask, stockChosen.has(`${kind}:${mask}`) ? name : build.get(mask) ?? name],
    );
    plan.kept += entries.length;
    if (!sameEntries(entries, buildEntries.get(kind) ?? [])) {
      plan.writes.push({ path: slotPath(kind), data: buildSlotFile(entries) });
      plan.slots.push(kind);
    }
  }
  plan.kept -= plan.replaced;

  for (const file of CODE_MENU_FILES) {
    const data = await readOrNull(card, `${CODE_MENU_DIR}/${file}`);
    const stock = ref.menus[file] ?? ref.menus[CODE_MENU_FALLBACK];
    const converted = data && stock ? withStockCodeMenuValues(data, stock) : null;
    if (converted) {
      plan.writes.push({ path: `${CODE_MENU_DIR}/${file}`, data: converted.data });
      plan.menuLines[file] = converted.changed;
    }
  }

  // The stage select's presets: every one Project+ has holds Project+'s switch bits, hazard
  // toggles and pages, also where the build has none of that name (the netplay codes read
  // SwitchFF, which builds for the Wii lack). A preset only the build has gets those of Project+'s
  // default, so that whichever the player switches to offers Project+'s stages with Project+'s
  // hazard toggles. The art table after them stays the build's own: it indexes the build's stage
  // select art, which its stage select code needs (with Project+'s art file the game crashes on
  // entering the stage select).
  const stockSwitch = new Map(Object.entries(ref.switches).map(([name, hex]) => [name.toLowerCase(), { name, hex }]));
  const ownSwitches = (await listFiles(card, STAGE_SWITCH_DIR)).filter((f) => STAGE_SWITCH_NAME.test(f.name));
  const ownNames = new Set(ownSwitches.map((f) => f.name.toLowerCase()));
  const defaultSwitch = Buffer.from(ref.switches[STAGE_SWITCH_DEFAULT] ?? "", "hex");
  /** Project+'s preset with the art table of the build's preset `own`; all Project+'s when `own` is none or of another size. */
  const withOwnArtTable = (stock: Buffer, own: Buffer | null) =>
    own && own.length === stock.length
      ? Buffer.concat([stock.subarray(0, STAGE_ART_TABLE_OFFSET), own.subarray(STAGE_ART_TABLE_OFFSET)])
      : stock;
  for (const file of ownSwitches) {
    const stock = stockSwitch.get(file.name.toLowerCase());
    const own = await card.readFile(`${STAGE_SWITCH_DIR}/${file.name}`);
    const want = withOwnArtTable(stock ? Buffer.from(stock.hex, "hex") : defaultSwitch, own);
    if (want.length > 0 && !own.equals(want)) {
      plan.writes.push({ path: `${STAGE_SWITCH_DIR}/${file.name}`, data: want });
      plan.presets.push(file.name);
    }
  }
  const ownDefault = await readOrNull(card, `${STAGE_SWITCH_DIR}/${STAGE_SWITCH_DEFAULT}`);
  for (const { name, hex } of stockSwitch.values()) {
    if (!ownNames.has(name.toLowerCase())) {
      plan.writes.push({
        path: `${STAGE_SWITCH_DIR}/${name}`,
        data: withOwnArtTable(Buffer.from(hex, "hex"), ownDefault),
      });
      plan.presets.push(name);
    }
  }
  // The sub-lists go with the 0x4000 / 0x8000 entries, which are Project+'s by now: the folder
  // becomes Project+'s, file for file.
  const stockLists = new Map(Object.entries(ref.stageLists).map(([file, d]) => [file.toLowerCase(), { file, ...d }]));
  const ownLists = await listTree(card, STAGE_LIST_DIR);
  const ownListPaths = new Map(ownLists.map((f) => [f.path.toLowerCase(), f]));
  for (const { file, size, sha256: digest } of stockLists.values()) {
    const own = ownListPaths.get(file.toLowerCase());
    if (!own || own.size !== size || sha256(await card.readFile(`${STAGE_LIST_DIR}/${own.path}`)) !== digest) {
      plan.stockFiles.push({ path: `${STAGE_LIST_DIR}/${file}`, size, sha256: digest });
      plan.stageLists.written++;
    }
  }
  const stockFolders = new Set([...stockLists.keys()].map((file) => file.split("/")[0]));
  const emptied = new Set<string>();
  for (const own of ownLists) {
    if (!stockLists.has(own.path.toLowerCase())) {
      plan.removes.push(`${STAGE_LIST_DIR}/${own.path}`);
      plan.stageLists.deleted++;
      if (own.folder && !stockFolders.has(own.folder.toLowerCase())) {
        emptied.add(own.folder);
      }
    }
  }
  plan.removeDirs.push(...[...emptied].map((folder) => `${STAGE_LIST_DIR}/${folder}`));

  // Stage builder stages are played from the card by name: two cards' own are never the same.
  for (const file of await listFiles(card, STAGE_BUILDER_DIR)) {
    plan.removes.push(`${STAGE_BUILDER_DIR}/${file.name}`);
  }

  for (const file of [...plan.writes, ...plan.stockFiles].map((f) => f.path).concat(plan.removes)) {
    const size = await planned.ownSize(file);
    if (size !== null) {
      plan.freedSizes.push(size);
    }
  }
  return plan;
}

/** Bytes of the card's free space the plan takes, in whole clusters (negative: it frees space). */
export function planNeedsBytes(plan: OnlineCardPlan, clusterSize: number): number {
  const clusters = (sizes: number[]) => sizes.reduce((sum, size) => sum + Math.ceil(size / clusterSize), 0);
  const written = [...plan.writes.map((w) => w.data.length), ...plan.stockFiles.map((f) => f.size)];
  return (clusters(written) - clusters(plan.freedSizes)) * clusterSize;
}

// ------------------------------------------------------------------ applying it

/** Whether `card` has every one of `files` with the reference's bytes: it can stand for the release's card. */
export async function hasStockFiles(card: string, files: StockFile[]): Promise<boolean> {
  let image: FatImage | null = null;
  try {
    image = await FatImage.open(card);
    for (const file of files) {
      const entry = await image.stat(file.path);
      if (!entry || entry.isDirectory || entry.size !== file.size) {
        return false;
      }
    }
    for (const file of files) {
      if (sha256(await image.readFile(file.path)) !== file.sha256) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    await image?.close();
  }
}

/** Room left for directories that grow by a cluster when a file is added to them. */
const DIRECTORY_SLACK_CLUSTERS = 16;

/**
 * Applies `plan` to `image` (the launcher's copy). `stockCard` is a card of the release, only
 * read; needed when the plan has `stockFiles`. Throws before anything is written when the copy
 * has no room (OnlineCardFullError) or `stockCard` lacks a file; after writing, the FAT check
 * must find no new problem and every written file must read back identical.
 */
export async function applyOnlineCard(
  image: string,
  plan: OnlineCardPlan,
  stockCard: string | null,
  opts: { log?: (message: string) => void } = {},
): Promise<void> {
  if (isEmptyPlan(plan)) {
    return;
  }
  const written = new Map<string, string>(plan.writes.map((w) => [w.path, sha256(w.data)]));
  let stock: FatImage | null = null;
  let before: string[];
  let after: string[];
  const vol = await Fat32Volume.open(image, { writable: true });
  try {
    const need = planNeedsBytes(plan, vol.clusterSize) + DIRECTORY_SLACK_CLUSTERS * vol.clusterSize;
    const free = vol.freeClusters() * vol.clusterSize;
    if (planNeedsBytes(plan, vol.clusterSize) > 0 && need > free) {
      throw new OnlineCardFullError(need, free);
    }
    if (plan.stockFiles.length > 0) {
      if (!stockCard || !(await hasStockFiles(stockCard, plan.stockFiles))) {
        throw new OnlineCardError(
          `Project+'s own stage files are needed for this card, and ${stockCard ?? "no card"} does not have them.`,
        );
      }
      stock = await FatImage.open(stockCard);
    }
    before = await vol.check();
    if (before.length > 0) {
      opts.log?.(`SD card ${image} already had FAT problems before the conversion: ${before.slice(0, 5).join("; ")}`);
    }
    // Everything the plan replaces is deleted first: on a nearly full card the room that frees
    // is there for whichever file is written first.
    for (const file of [...plan.removes, ...plan.writes.map((w) => w.path), ...plan.stockFiles.map((f) => f.path)]) {
      await vol.delete(file);
    }
    for (const dir of plan.removeDirs) {
      await vol.removeEmptyDir(dir);
    }
    for (const write of plan.writes) {
      await vol.writeFile(write.path, write.data);
    }
    for (const file of plan.stockFiles) {
      const data = await stock!.readFile(file.path);
      if (sha256(data) !== file.sha256) {
        throw new OnlineCardError(`${file.path} of ${stockCard} changed while it was read.`);
      }
      await vol.writeFile(file.path, data);
      written.set(file.path, file.sha256);
    }
    await vol.flush();
    after = await vol.check();
  } finally {
    await vol.close();
    await stock?.close();
  }
  const known = new Set(before);
  const added = after.filter((p) => !known.has(p));
  if (added.length > 0) {
    throw new OnlineCardError(`FAT check failed after the conversion: ${added.slice(0, 5).join("; ")}`);
  }
  // Read back through the independent reader, as the plugin is (sd_card.ts patchImage).
  const reader = await FatImage.open(image);
  try {
    for (const [file, digest] of written) {
      if (sha256(await reader.readFile(file)) !== digest) {
        throw new OnlineCardError(`${file} does not read back identical from ${image}`);
      }
    }
    for (const file of [...plan.removes, ...plan.removeDirs]) {
      if (await reader.exists(file)) {
        throw new OnlineCardError(`${file} is still on ${image}`);
      }
    }
  } finally {
    await reader.close();
  }
}
