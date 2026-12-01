import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { expect, it } from "vitest";

it("generates the Zotero update entry and checksums from a fixture build", async () => {
  const build = await mkdtemp(join(tmpdir(), "reader-bridge-updates-"));
  try {
    const manifest = {
      manifest_version: 2,
      name: "Fixture reader",
      version: "2.4.8",
      applications: {
        zotero: {
          id: "zotero-reader-bridge@local",
          strict_min_version: "10.0.5",
          strict_max_version: "10.1.*",
          update_url: "https://example.invalid/updates.json",
        },
      },
    };
    // Scaffold stages addon/manifest.json before packing the same bytes into the XPI.
    const data = Buffer.from(JSON.stringify(manifest));
    await mkdir(join(build, "addon"));
    await writeFile(join(build, "addon", "manifest.json"), data);
    const archive = new AdmZip();
    archive.addFile("manifest.json", data);
    archive.addFile("bootstrap.js", Buffer.from("function startup() {}"));
    const xpiName = "zotero-reader-bridge.xpi";
    await writeFile(join(build, xpiName), archive.toBuffer());

    const script = fileURLToPath(new URL("../scripts/make-updates-json.mjs", import.meta.url));
    execFileSync(process.execPath, [script, build]);

    const digest = async (name: string) =>
      createHash("sha256").update(await readFile(join(build, name))).digest("hex");
    const xpiHash = await digest(xpiName);
    // AddonUpdateChecker.sys.mjs 136–220,239 in Zotero 10.0.9.
    expect(JSON.parse(await readFile(join(build, "updates.json"), "utf8"))).toEqual({
      addons: {
        "zotero-reader-bridge@local": {
          updates: [{
            version: "2.4.8",
            update_link: "https://github.com/kltng/zotero-reader-plugin/releases/download/v2.4.8/zotero-reader-bridge.xpi",
            update_hash: "sha256:" + xpiHash,
            applications: { zotero: { strict_min_version: "10.0.5", strict_max_version: "10.1.*" } },
          }],
        },
      },
    });
    expect(await readFile(join(build, "SHA256SUMS"), "utf8")).toBe(
      `${xpiHash}  ${xpiName}\n${await digest("updates.json")}  updates.json\n`,
    );
  } finally {
    await rm(build, { recursive: true, force: true });
  }
});
