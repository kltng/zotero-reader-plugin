import { defineConfig } from "zotero-plugin-scaffold";
export default defineConfig({
  source: ["assets", "src"],
  dist: "build",
  name: "Zotero Reader Bridge",
  id: "zotero-reader-bridge@local",
  namespace: "zotero-reader-bridge",
  xpiName: "zotero-reader-bridge",
  build: {
    fluent: { prefixFluentMessages: false, prefixLocaleFiles: false, ignore: [], dts: false },
    prefs: { prefix: "extensions.zotero-reader-bridge", dts: false, prefixPrefKeys: false },
    assets: ["assets/**/*.*"],
    makeManifest: { enable: false },
    makeUpdateJson: { updates: [], hash: false },
    esbuildOptions: [
      {
        entryPoints: ["src/index.ts"],
        outfile: "addon/bridge.js",
        bundle: true,
        format: "iife",
        globalName: "ReaderBridgeBundle",
        platform: "browser",
        target: "firefox140",
        legalComments: "none",
      },
    ],
  },
});
