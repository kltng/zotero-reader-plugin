import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  deadlineMs,
  errorEnvelope,
  fileToken,
  MEDIA,
  outputs,
  PREFIX,
  type Operation,
} from "@zotero-reader-bridge/shared";

export function baseURL(raw = "http://127.0.0.1:23119") {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/u.exec(raw);
  if (!match || match[0] !== raw || (match[1] && (+match[1] < 1 || +match[1] > 65535)))
    throw new Error("Invalid ZOTERO_BASE_URL");
  return raw;
}
export function config(env: NodeJS.ProcessEnv) {
  return {
    base: baseURL(env.ZOTERO_BASE_URL),
    tokenPath:
      env.ZOTERO_READER_BRIDGE_TOKEN_FILE ??
      join(homedir(), "Library", "Application Support", "zotero-reader-bridge", "token"),
  };
}
export type ToolOp = Exclude<Operation, "discovery">;
const failure = (code: string, message = code) => ({ error: { code, message } });
export function client(settings: ReturnType<typeof config>, fetcher = fetch) {
  const base = baseURL(settings.base);
  return async (op: ToolOp, input: object) => {
    let token;
    try {
      token = fileToken(await readFile(settings.tokenPath, "utf8"));
    } catch {
      /* token unavailable */
    }
    if (!token) return failure("TOKEN_UNAVAILABLE");
    const signal = AbortSignal.timeout(deadlineMs(op) + 5000);
    let response: Response;
    try {
      response = await fetcher(base + PREFIX + op, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "Content-Type": MEDIA },
        body: JSON.stringify({ auth: token, input }),
      });
    } catch (e) {
      if ((e as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED")
        return failure("ZOTERO_NOT_REACHABLE");
      return failure(signal.aborted ? "READER_TIMEOUT" : "TRANSPORT_ERROR");
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      if (signal.aborted) return failure("READER_TIMEOUT");
    }
    const envelope = errorEnvelope.safeParse(data);
    if (envelope.success)
      return envelope.data.error.code === "FORBIDDEN"
        ? failure("AUTH_FAILED", "Token rotated, plugin reinstalled, or another program on the port.")
        : envelope.data;
    if (response.status === 404)
      return failure(
        "PLUGIN_NOT_AVAILABLE",
        "Plugin not installed, disabled, or unsupported Zotero version.",
      );
    if (response.ok) {
      const parsed = outputs[op].safeParse(data);
      if (parsed.success) return parsed.data;
    }
    return failure("HTTP_" + response.status);
  };
}
