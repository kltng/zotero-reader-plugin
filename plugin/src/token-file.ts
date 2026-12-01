import { fileToken } from "@zotero-reader-bridge/shared";

export interface TokenIO {
  stat(path: string): Promise<{ type: string; permissions: number; size: number }>;
  isSymlink(path: string): boolean;
  makeDirectory(
    path: string,
    options: { createAncestors: boolean; ignoreExisting: boolean; permissions: number },
  ): Promise<void>;
  setPermissions(path: string, permissions: number, honorUmask: boolean): Promise<void>;
  read(path: string, options: { maxBytes: number }): Promise<Uint8Array>;
  write(
    path: string,
    bytes: Uint8Array,
    options: { mode: "create" | "overwrite"; flush?: boolean },
  ): Promise<unknown>;
  move(from: string, to: string, options?: { noOverwrite: boolean }): Promise<void>;
  remove(path: string): Promise<void>;
}
function missing(error: unknown) {
  const e = error as { name?: string; result?: number } | null;
  return (
    e?.name === "NotFoundError" || e?.name === "NS_ERROR_FILE_NOT_FOUND" || e?.result === 0x80520012
  );
}
function existsError(error: unknown) {
  const e = error as { name?: string; result?: number } | null;
  return (
    e?.name === "NoModificationAllowedError" ||
    e?.name === "NS_ERROR_FILE_ALREADY_EXISTS" ||
    e?.result === 0x80520008
  );
}
const unsafe = () => new Error("UNSAFE_TOKEN_PATH");

export class TokenFile {
  private chain = Promise.resolve();
  private current: string | null = null;
  private readonly path: string;
  constructor(
    private io: TokenIO,
    private directory: string,
    private random: (n: number) => Uint8Array,
  ) {
    this.path = directory + "/token";
  }
  get token() {
    return this.current;
  }

  private async classify(path: string, expected: string) {
    try {
      if (this.io.isSymlink(path)) {
        this.current = null;
        throw unsafe();
      }
      const stat = await this.io.stat(path);
      if (stat.type !== expected) {
        this.current = null;
        throw unsafe();
      }
      return stat;
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  private hex(length: number) {
    const bytes = this.random(length);
    if (bytes.length !== length) throw new Error("RNG_FAILED");
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  private async install(create: boolean): Promise<string> {
    const tmp = this.directory + "/token." + this.hex(16) + ".tmp";
    const token = this.hex(32);
    try {
      await this.io.write(tmp, new Uint8Array(), { mode: "create" });
    } catch (e) {
      // An I/O failure can leave a newly created entry. An exclusive-create collision belongs to someone else.
      if (!existsError(e) && (await this.classify(tmp, "regular"))) await this.io.remove(tmp);
      throw e;
    }
    let moved = false;
    try {
      await this.io.setPermissions(tmp, 0o600, false);
      await this.io.write(tmp, new TextEncoder().encode(token), { mode: "overwrite", flush: true });
      try {
        await this.io.move(tmp, this.path, create ? { noOverwrite: true } : undefined);
        moved = true;
        return token;
      } catch (e) {
        if (!create || !existsError(e) || !(await this.classify(this.path, "regular"))) throw e;
        return await this.useOrCreate(false);
      }
    } finally {
      if (!moved) await this.io.remove(tmp);
    }
  }
  private async useOrCreate(rotate: boolean): Promise<string> {
    const stat = await this.classify(this.path, "regular");
    if (!stat) return this.install(true);
    if ((stat.permissions & 0o7777) !== 0o600) {
      this.current = null;
      await this.io.remove(this.path);
      return this.install(true);
    }
    if (!rotate && (stat.size === 64 || stat.size === 65)) {
      // Read bytes without Unicode BOM stripping or replacement.
      const token = fileToken(String.fromCharCode(...(await this.io.read(this.path, { maxBytes: 66 }))));
      if (token) return token;
    }
    return this.install(false);
  }
  private async provision(rotate: boolean) {
    let dir = await this.classify(this.directory, "directory");
    if (!dir) {
      await this.io.makeDirectory(this.directory, {
        permissions: 0o700,
        createAncestors: true,
        ignoreExisting: true,
      });
      dir = await this.classify(this.directory, "directory");
      if (!dir) throw unsafe();
    }
    if ((dir.permissions & 0o7777) !== 0o700) {
      this.current = null;
      if (await this.classify(this.path, "regular")) await this.io.remove(this.path);
      await this.io.setPermissions(this.directory, 0o700, false);
    }
    this.current = await this.useOrCreate(rotate);
  }
  private enqueue(rotate: boolean) {
    const operation = this.chain.then(() => this.provision(rotate));
    this.chain = operation.catch(() => {});
    return operation;
  }
  start() {
    this.current = null;
    return this.enqueue(false);
  }
  rotate() {
    return this.enqueue(true);
  }
}

export function hostTokenFile() {
  const { classes, interfaces } = Components;
  const rng = classes["@mozilla.org/security/random-generator;1"].getService(
    interfaces.nsIRandomGenerator,
  );
  const directory = PathUtils.join(
    Services.dirsvc.get("Home", interfaces.nsIFile).path,
    "Library",
    "Application Support",
    "zotero-reader-bridge",
  );
  const io: TokenIO = {
    stat: (path) => IOUtils.stat(path),
    makeDirectory: (path, options) => IOUtils.makeDirectory(path, options),
    setPermissions: (path, mode, umask) => IOUtils.setPermissions(path, mode, umask),
    read: (path, options) => IOUtils.read(path, options),
    write: (path, data, options) => IOUtils.write(path, data, options),
    move: (from, to, options) => IOUtils.move(from, to, options),
    remove: (path) => IOUtils.remove(path),
    isSymlink(path) {
      const file = classes["@mozilla.org/file/local;1"].createInstance(interfaces.nsIFile);
      file.initWithPath(path);
      return file.isSymlink();
    },
  };
  return new TokenFile(io, directory, (n) => Uint8Array.from(rng.generateRandomBytes(n)));
}
