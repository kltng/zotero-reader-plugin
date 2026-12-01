import "./zod-config.js";
import { z } from "zod";
import { inputs, type Operation } from "@zotero-reader-bridge/shared";
import { list, getContext } from "./adapter/common.js";
import { search } from "./adapter/search.js";
import { getAnnotations } from "./adapter/get-annotations.js";
import { read } from "./adapter/read.js";
import { navigate } from "./adapter/navigate.js";
import { register } from "./http.js";
import { hostTokenFile } from "./token-file.js";

let cleanup: (() => void) | undefined;
export async function startup(version: string, bundleURL: string) {
  const token = hostTokenFile();
  await token.start();
  const caps = { selection: true, read: true, search: true, annotations: true, navigate: true };
  const api = {
    async rotateToken() {
      try {
        await token.rotate();
      } catch {
        // A mandatory exposure repair can already have invalidated the in-memory token.
        if (token.token === null && Zotero.ReaderBridge === api) {
          shutdown();
          Zotero.logError("TOKEN_REPAIR_FAILED");
        }
        throw new Error("TOKEN_ROTATION_FAILED");
      }
    },
  };
  const remove = register(Zotero.Server.Endpoints, {
    bundleURL,
    port: () => Zotero.Server.port,
    token: () => token.token,
    log: (code) => Zotero.logError(code),
    decode: (stream, n) => Zotero.Server.networkStreamToString(stream, n),
    async run(...[op, input, deadline, wait]) {
      if (op === "search") return search(Zotero, input, deadline);
      if (op === "get_annotations") return getAnnotations(Zotero, input, deadline);
      if (op === "read") return read(Zotero, input, deadline);
      if (op === "navigate") return navigate(Zotero, input, deadline, wait);
      if (op === "list_tabs") return list(Zotero, deadline);
      if (op === "get_context") return getContext(Zotero, input.target, deadline);
      return {
        plugin: { version },
        zotero: { version: Zotero.version, probedHostBuild: "10.0.9" },
        operations: (Object.keys(inputs) as Operation[]).map((name) => ({
          name,
          inputSchema: z.toJSONSchema(inputs[name]),
        })),
        formats: { pdf: caps, epub: caps, snapshot: caps },
      };
    },
  });
  try {
    if ("ReaderBridge" in Zotero) throw new Error("GLOBAL_CONFLICT");
    Zotero.ReaderBridge = api;
    cleanup = () => {
      remove();
      if (Zotero.ReaderBridge === api) delete Zotero.ReaderBridge;
    };
  } catch (e) {
    remove();
    throw e;
  }
}
export function shutdown() {
  cleanup?.();
  cleanup = undefined;
}
