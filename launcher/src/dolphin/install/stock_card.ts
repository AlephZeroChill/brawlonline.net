// Project+'s own card for a custom build's conversion (online_card.ts). A player on a custom build
// has replaced the release's card in the User folder with their own, and the launcher keeps no
// second copy of 2 GB for everyone. So for them the release is downloaded again, once, and its
// card kept in `<netplay>/pplus/stock/Wii/sd.raw` for the next build they install. Nothing here
// touches the player's own Project+ files: the download has its own folder.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import fs from "fs";
import path from "path";

import { DiskSpaceError, isDiskFull } from "./disk_space";
import type { StockFile } from "./online_card";
import { hasStockFiles, OnlineCardError } from "./online_card";
import type { PPlusProgress, PPlusRelease, PPlusTarget } from "./pplus_release";
import { installProjectPlusFiles, sdCardPath } from "./pplus_release";

/** The folder the release is downloaded into for its card (`<netplay>/pplus/stock`). */
export function stockCardFolder(storeDir: string): string {
  return path.join(storeDir, "stock");
}

/**
 * Where installProjectPlusFiles puts the release for its card: a User folder, a store and a
 * download folder of its own, so a download of the player's own Project+ files running at the
 * same time shares no file with it.
 */
export function stockCardTarget(storeDir: string): PPlusTarget {
  const folder = stockCardFolder(storeDir);
  return { userFolder: folder, storeDir: path.join(folder, "store"), downloadDir: path.join(folder, "downloads") };
}

export type StockCardOptions = {
  /** Project+'s files the conversion needs: a card that has them all, byte for byte, is taken. */
  files: StockFile[];
  /** Cards to try first, in order (development and tests: `PPO_PPLUS_STOCK_CARD`, the User template's). */
  candidates: string[];
  /** The launcher's Project+ store (`projectPlusStoreFolder`). */
  storeDir: string;
  release: PPlusRelease;
  onProgress?: (progress: PPlusProgress) => void;
  log?: (message: string) => void;
  /** Test hook: the download. */
  install?: typeof installProjectPlusFiles;
};

/**
 * A card of the release with `files` on it, only ever read: the first of `candidates` that has
 * them, else the card kept from an earlier download, else the release downloaded now (1.9 GB;
 * a download that broke off continues where it stopped). Of the download only the card is kept.
 * Throws an OnlineCardError that says what the player can do when it cannot be got.
 */
export async function findOrGetStockCard(opts: StockCardOptions): Promise<string> {
  const log = opts.log ?? (() => undefined);
  const target = stockCardTarget(opts.storeDir);
  const kept = sdCardPath(target.userFolder);
  for (const card of [...opts.candidates, kept]) {
    if (await hasStockFiles(card, opts.files)) {
      return card;
    }
  }
  const what =
    `Your SD card is a custom build of Project+: ${opts.files.length} of its stage files load another layout than ` +
    `Project+ ${opts.release.version}'s, and to play online the launcher's copy of the card gets Project+'s own instead. `;
  log(
    `The SD card is a custom build that needs ${opts.files.length} of Project+'s own stage files: getting the release`,
  );
  try {
    // A card there that lacks the files is not the release's: got again.
    await fs.promises.rm(kept, { force: true });
    await (opts.install ?? installProjectPlusFiles)({
      target,
      release: opts.release,
      onProgress: opts.onProgress,
      log,
    });
  } catch (err) {
    if (err instanceof DiskSpaceError || isDiskFull(err)) {
      throw err;
    }
    const why = err instanceof Error ? err.message : String(err);
    log(`Could not get Project+'s own card: ${why}`);
    throw new OnlineCardError(
      `${what}Downloading them (Project+ ${opts.release.version}, ${(opts.release.size / 1e9).toFixed(1)} GB, once) ` +
        `failed: ${why} Check your connection and press Play again: the download continues where it stopped.`,
    );
  }
  if (!(await hasStockFiles(kept, opts.files))) {
    throw new OnlineCardError(
      `${what}The Project+ ${opts.release.version} card that was downloaded (${kept}) does not have them all. ` +
        `Please send a bug report.`,
    );
  }
  // The launcher files and the save template came with it; only the card is needed.
  for (const extra of [path.join(target.userFolder, "Launcher"), target.storeDir, target.downloadDir]) {
    await fs.promises.rm(extra, { recursive: true, force: true }).catch(() => undefined);
  }
  return kept;
}
