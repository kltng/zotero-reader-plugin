import { Build, Config } from "zotero-plugin-scaffold";

const context = await Config.loadConfig({ dist: "build" });
const builder = new Build(context);
await builder.run();
