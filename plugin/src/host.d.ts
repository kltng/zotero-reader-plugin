import type { TokenIO } from "./token-file.js";
import type { ReaderHost } from "./adapter/native.js";
import type { Registry } from "./http.js";
declare global {
  const Zotero: ReaderHost & {
    version: string;
    ReaderBridge?: { rotateToken(): Promise<void> };
    Server: {
      port: number;
      Endpoints: Registry;
      networkStreamToString(stream: unknown, length: number): string;
    };
    logError(code: string): void;
  };
  const IOUtils: Omit<TokenIO, "isSymlink">;
  const PathUtils: { join(...components: string[]): string };
  const Services: { dirsvc: { get(key: string, type: unknown): { path: string } } };
  const Components: {
    classes: {
      "@mozilla.org/security/random-generator;1": {
        getService(type: unknown): { generateRandomBytes(length: number): number[] };
      };
      "@mozilla.org/file/local;1": {
        createInstance(type: unknown): { initWithPath(path: string): void; isSymlink(): boolean };
      };
    };
    interfaces: { nsIFile: unknown; nsIRandomGenerator: unknown };
    utils: { cloneInto(data: unknown, owner: object): unknown };
  };
}
