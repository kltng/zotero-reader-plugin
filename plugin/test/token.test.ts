import { expect, it, vi } from "vitest";
import { tokenHost, directory, path } from "./token-io.js";
it("creates a private hex token, installs via noOverwrite, then reuses optional LF", async () => {
  const h = tokenHost();
  const manager = h.manager();
  await manager.start();
  expect(manager.token).toMatch(/^[0-9a-f]{64}$/u);
  expect(h.files.get(path)?.permissions).toBe(0o600);
  expect(h.files.get(directory)?.permissions).toBe(0o700);
  expect(h.trace).toContain("create-move " + path);
  h.files.get(path)!.content += "\n";
  h.trace.length = 0;
  const restarted = h.manager();
  await restarted.start();
  expect(restarted.token).toBe(manager.token);
  expect(h.trace).toEqual([]);
});
it.each([directory, path])("durably invalidates the token before repairing %s", async (unsafe) => {
  const h = tokenHost();
  const manager = h.manager();
  await manager.start();
  const old = manager.token;
  h.files.get(unsafe)!.permissions = 0o644;
  h.trace.length = 0;
  const fresh = h.manager();
  await fresh.start();
  expect(fresh.token).not.toBe(old);
  expect(h.trace[0]).toBe("remove " + path);
  if (unsafe === directory) expect(h.trace[1]).toBe("chmod " + directory);
  expect(h.trace.at(-1)).toBe("create-move " + path);
});
it.each(["directory", "other", "symlink"])(
  "refuses a %s token even in an insecure directory",
  async (type) => {
    const h = tokenHost();
    await h.manager().start();
    Object.assign(h.files.get(path)!, { type });
    h.files.get(directory)!.permissions = 0o755;
    h.trace.length = 0;
    const manager = h.manager();
    await expect(manager.start()).rejects.toThrow("UNSAFE_TOKEN_PATH");
    expect(manager.token).toBeNull();
    expect(h.trace).toEqual([]);
  },
);
it.each(["regular", "symlink", "other"])("refuses a %s token directory", async (type) => {
  const h = tokenHost();
  h.files.set(directory, { type, permissions: 0o700, content: "" });
  await expect(h.manager().start()).rejects.toThrow("UNSAFE_TOKEN_PATH");
  expect(h.trace).toEqual([]);
});
it("repairs an insecure directory even when the token is already absent", async () => {
  const h = tokenHost();
  h.files.set(directory, { type: "directory", permissions: 0o755, content: "" });
  await h.manager().start();
  expect(h.trace[0]).toBe("chmod " + directory);
  expect(h.files.get(directory)?.permissions).toBe(0o700);
});
it("leaves no exposed token after chmod failure and recovers on restart", async () => {
  const h = tokenHost();
  const first = h.manager();
  await first.start();
  h.files.get(directory)!.permissions = 0o755;
  vi.spyOn(h.io, "setPermissions").mockRejectedValueOnce({ name: "NotAllowedError" });
  await expect(h.manager().start()).rejects.toBeDefined();
  expect(h.files.has(path)).toBe(false);
  const restart = h.manager();
  await restart.start();
  expect(restart.token).not.toBe(first.token);
});
it("fails closed on invalidation failure", async () => {
  const h = tokenHost();
  await h.manager().start();
  h.files.get(path)!.permissions = 0o644;
  vi.spyOn(h.io, "remove").mockRejectedValueOnce({ name: "NotAllowedError" });
  const restart = h.manager();
  await expect(restart.start()).rejects.toBeDefined();
  expect(restart.token).toBeNull();
});
it("replaces malformed private data, including invalid data of the correct length", async () => {
  const h = tokenHost();
  await h.manager().start();
  h.files.get(path)!.content = "A".repeat(64);
  h.trace.length = 0;
  const restart = h.manager();
  await restart.start();
  expect(restart.token).toBe(h.files.get(path)?.content);
  expect(h.trace.at(-1)).toBe("replace-move " + path);
  expect(h.trace).not.toContain("remove " + path);
});
it("fails closed if mandatory replacement fails; a failed explicit rotation retains the old token", async () => {
  const h = tokenHost();
  const manager = h.manager();
  await manager.start();
  const old = manager.token;
  vi.spyOn(h.io, "move").mockRejectedValue({ name: "NotAllowedError" });
  await expect(manager.rotate()).rejects.toBeDefined();
  expect(manager.token).toBe(old);
  expect(h.files.get(path)?.content).toBe(old);
  h.files.get(path)!.content = "bad";
  const restart = h.manager();
  await expect(restart.start()).rejects.toBeDefined();
  expect(restart.token).toBeNull();
  expect([...h.files.keys()]).toEqual([directory, path]);
});
it("two concurrent creators use unique temp paths and adopt the winner", async () => {
  const h = tokenHost();
  const first = h.manager();
  const second = h.manager();
  await Promise.all([first.start(), second.start()]);
  expect(first.token).toBe(second.token);
  expect(new Set(h.trace.filter((s) => s.startsWith("create "))).size).toBe(2);
  expect([...h.files.keys()].sort()).toEqual([directory, path]);
});
it.each(["unsafe", "malformed", "exposed"])("reclassifies a %s file that won CREATE", async (kind) => {
  const h = tokenHost();
  const move = h.io.move;
  vi.spyOn(h.io, "move")
    .mockImplementationOnce(async () => {
      h.files.set(path, {
        type: kind === "unsafe" ? "symlink" : "regular",
        permissions: kind === "exposed" ? 0o644 : 0o600,
        content: "bad",
      });
      throw { name: "NoModificationAllowedError" };
    })
    .mockImplementation(move);
  const manager = h.manager();
  if (kind === "unsafe") {
    await expect(manager.start()).rejects.toThrow();
    expect(h.files.get(path)?.type).toBe("symlink");
  } else {
    await manager.start();
    expect(manager.token).toBe(h.files.get(path)?.content);
    expect(h.trace).toContain((kind === "malformed" ? "replace-move " : "remove ") + path);
  }
});
it("rotations serialize, even across a failed move", async () => {
  const h = tokenHost();
  const m = h.manager();
  await m.start();
  const move = h.io.move;
  let active = 0;
  let count = 0;
  vi.spyOn(h.io, "move").mockImplementation(async (...args) => {
    expect(++active).toBe(1);
    await new Promise((r) => setTimeout(r, 1));
    active--;
    if (++count === 2) throw { name: "AbortError" };
    await move(...args);
  });
  const outcome = await Promise.allSettled([m.rotate(), m.rotate(), m.rotate()]);
  expect(outcome.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(m.token).toBe(h.files.get(path)?.content);
});
it.each([{ name: "NS_ERROR_FILE_NOT_FOUND" }, { result: 0x80520012 }])(
  "accepts missing nsIFile errors without instanceof",
  async (error) => {
    const h = tokenHost();
    vi.spyOn(h.io, "isSymlink").mockImplementation((p) => {
      if (!h.files.has(p)) throw error;
      return false;
    });
    await h.manager().start();
    expect(h.files.has(path)).toBe(true);
  },
);
it("does not adopt a destination after an unrelated move failure", async () => {
  const h = tokenHost();
  vi.spyOn(h.io, "move").mockImplementationOnce(async () => {
    h.files.set(path, { type: "regular", permissions: 0o600, content: "a".repeat(64) });
    throw { name: "NotAllowedError" };
  });
  const manager = h.manager();
  await expect(manager.start()).rejects.toMatchObject({ name: "NotAllowedError" });
  expect(manager.token).toBeNull();
  expect(h.files.size).toBe(2);
});
it("removes its partial temp after create fails, leaves a colliding temp intact", async () => {
  for (const collision of [false, true]) {
    const h = tokenHost();
    vi.spyOn(h.io, "write").mockImplementationOnce(async (p) => {
      h.files.set(p, { type: "regular", permissions: 0o600, content: "" });
      throw { name: collision ? "NoModificationAllowedError" : "AbortError" };
    });
    await expect(h.manager().start()).rejects.toBeDefined();
    expect([...h.files.keys()].filter((p) => p.endsWith(".tmp")).length).toBe(collision ? 1 : 0);
  }
});
