// In-memory IOUtils shape: file.js 1245 (exclusive create), data/item.js 3358
// (move/noOverwrite), file.js 1402 (isSymlink), and SPEC S1's injected failures.
import type { TokenIO } from "../src/token-file.js";
import { TokenFile } from "../src/token-file.js";
export const directory = "/test/Library/Application Support/zotero-reader-bridge";
export const path = directory + "/token";
export function tokenHost() {
  const files = new Map<string, { type: string; permissions: number; content: string }>();
  const trace: string[] = [];
  const absent = { name: "NotFoundError" };
  const entry = (p: string) => {
    const node = files.get(p);
    if (!node) throw absent;
    return node;
  };
  let seq = 0;
  const random = (n: number) => new Uint8Array(n).fill(++seq);
  const io: TokenIO = {
    isSymlink: (p) => files.get(p)?.type === "symlink",
    async stat(p) {
      const f = entry(p);
      return { ...f, size: f.content.length };
    },
    async makeDirectory(p, o) {
      if (!files.has(p)) files.set(p, { type: "directory", permissions: o.permissions, content: "" });
    },
    async setPermissions(p, mode) {
      trace.push("chmod " + p);
      entry(p).permissions = mode;
    },
    async read(p) {
      return new TextEncoder().encode(entry(p).content);
    },
    async write(p, bytes, o) {
      trace.push(o.mode + " " + p);
      if (o.mode === "create") {
        if (files.has(p)) throw { name: "NoModificationAllowedError" };
        files.set(p, { type: "regular", permissions: 0o644, content: "" });
      } else if (entry(p).permissions !== 0o600) throw new Error("Secret written before chmod");
      entry(p).content = new TextDecoder().decode(bytes);
    },
    async move(from, to, o) {
      trace.push((o?.noOverwrite ? "create-move " : "replace-move ") + to);
      if (o?.noOverwrite && files.has(to)) throw { name: "NoModificationAllowedError" };
      files.set(to, entry(from));
      files.delete(from);
    },
    async remove(p) {
      trace.push("remove " + p);
      entry(p);
      files.delete(p);
    },
  };
  const manager = () => new TokenFile(io, directory, random);
  return { io, files, manager, trace, random };
}
