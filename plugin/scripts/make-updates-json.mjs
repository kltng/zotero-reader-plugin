import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { argv } from "node:process";

const buildDir = argv[2] ?? join(import.meta.dirname, "../build");
const xpiName = "zotero-reader-bridge.xpi";
const releases = "https://github.com/kltng/zotero-reader-plugin/releases";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// Scaffold packs this staged manifest into the XPI.
const manifest = JSON.parse(await readFile(join(buildDir, "addon", "manifest.json"), "utf8"));
const { version, applications: { zotero } } = manifest;
const { id, strict_min_version, strict_max_version } = zotero;
const xpiHash = sha256(await readFile(join(buildDir, xpiName)));
const update = {
  version,
  update_link: `${releases}/download/v${version}/${xpiName}`,
  update_hash: `sha256:${xpiHash}`,
  applications: { zotero: { strict_min_version, strict_max_version } },
};
const updates = JSON.stringify({ addons: { [id]: { updates: [update] } } }, null, 2) + "\n";
await writeFile(join(buildDir, "updates.json"), updates);
await writeFile(join(buildDir, "SHA256SUMS"), `${xpiHash}  ${xpiName}\n${sha256(updates)}  updates.json\n`);
