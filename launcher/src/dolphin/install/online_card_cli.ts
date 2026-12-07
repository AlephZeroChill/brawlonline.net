// Development CLI for online_card.ts.
//
//   reference <card> [--release v3.2.1] [--out <file>]
//       Makes pplus_online_reference.json from a card of the Project+ release as it ships: what
//       it loads for every stage and holds in its Code Menu, as names and digests. Run it again
//       when the launcher moves to another release (pplus_release.ts).
//   plan <card> [--reference <file>]
//       Prints what the conversion would change on a card. Nothing is written.
//   convert <copy> <stock card> [--reference <file>]
//       Converts a copy of a card in place, with Project+'s files from the stock card.
//
//   npx ts-node --transpile-only src/dolphin/install/online_card_cli.ts reference <card>
//
// SPDX-License-Identifier: GPL-3.0-or-later

import fs from "fs";
import path from "path";

import { FatImage } from "../../brawl_assets/fat32";
import type { OnlineReference } from "./online_card";
import {
  applyOnlineCard,
  describePlan,
  onlineReferenceId,
  planNeedsBytes,
  planOnlineCard,
  readOnlineReference,
} from "./online_card";

const DEFAULT_REFERENCE = path.join(__dirname, "pplus_online_reference.json");

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args.splice(at, 2)[1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift();
  const referenceFile = option(args, "--reference") ?? DEFAULT_REFERENCE;
  const loadReference = async () => JSON.parse(await fs.promises.readFile(referenceFile, "utf8")) as OnlineReference;
  if (command === "reference" && args.length >= 1) {
    const release = option(args, "--release") ?? "v3.2.1";
    const out = option(args, "--out") ?? DEFAULT_REFERENCE;
    const card = await FatImage.open(args[0]);
    try {
      const ref = await readOnlineReference(card, release);
      await fs.promises.writeFile(out, JSON.stringify(ref) + "\n");
      console.log(
        `${out}: ${onlineReferenceId(ref)}, ${Object.keys(ref.slots).length} stage slots, ` +
          `${Object.keys(ref.stages).length} stage info files, ${Object.keys(ref.pacs).length} stage files, ` +
          `${Object.keys(ref.modules).length} modules`,
      );
    } finally {
      await card.close();
    }
    return;
  }
  if ((command === "plan" && args.length === 1) || (command === "convert" && args.length === 2)) {
    const ref = await loadReference();
    const started = Date.now();
    const card = await FatImage.open(args[0]);
    let plan;
    try {
      plan = await planOnlineCard(card, ref);
    } finally {
      await card.close();
    }
    console.log(`${args[0]}: ${describePlan(plan)}; planned in ${Date.now() - started} ms`);
    console.log(`slot files: ${plan.slots.join(" ") || "none"}`);
    for (const [file, lines] of Object.entries(plan.menuLines)) {
      console.log(`${file}: Project+'s value in ${JSON.stringify(lines)}`);
    }
    for (const file of [...plan.writes, ...plan.stockFiles]) {
      console.log(`write ${file.path}`);
    }
    for (const file of plan.removes) {
      console.log(`remove ${file}`);
    }
    console.log(`needs ${planNeedsBytes(plan, 4096)} bytes of the card's free space (4 KB clusters)`);
    if (command === "convert") {
      const applying = Date.now();
      await applyOnlineCard(args[0], plan, args[1], { log: console.log });
      console.log(`converted in ${Date.now() - applying} ms`);
    }
    return;
  }
  console.error("usage: online_card_cli.ts reference <card> | plan <card> | convert <copy> <stock card>");
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
