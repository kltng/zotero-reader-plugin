import { beforeDeadline, type NavigationWait } from "./deadline.js";
import {
  BridgeError,
  bytes,
  deadlineMs,
  inputs,
  MEDIA,
  PREFIX,
  type Operation,
  type SearchInput,
  type AnnotationsInput,
  type ReadInput,
  type NavigateInput,
  type Target,
} from "@zotero-reader-bridge/shared";

type Request = { headers: Record<string, string | undefined>; data: unknown };
type Result = [number, Record<string, string>, string, { logFilter: () => string }];
export type Registry = Record<
  string,
  new () => {
    supportedMethods: string[];
    supportedDataTypes: string[];
    init(request: Request): Promise<Result>;
  }
>;
type Dispatch =
  | ["discovery" | "list_tabs", object, number]
  | ["get_context", { target?: Target | undefined }, number]
  | ["search", SearchInput, number]
  | ["get_annotations", AnnotationsInput, number]
  | ["read", ReadInput, number]
  | ["navigate", NavigateInput, number, NavigationWait];
export interface EndpointHost {
  bundleURL: string;
  port(): number;
  token(): string | null;
  decode(stream: unknown, length: number): string;
  log(code: string): void;
  run(...request: Dispatch): Promise<unknown>;
}

function response(status: number, value: unknown): Result {
  const body = JSON.stringify(value);
  const size = bytes(body);
  if (size > 1024 * 1024) throw new BridgeError(500, "INTERNAL");
  return [
    status,
    { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    body,
    { logFilter: () => `[zotero-reader-bridge ${status} ${size} bytes]` },
  ];
}
function matches(auth: string, token: string | null) {
  let diff = auth.length ^ 64;
  for (let i = 0; i < 64; i++) diff |= auth.charCodeAt(i) ^ (token?.charCodeAt(i) ?? 0);
  return token !== null && diff === 0;
}
async function handle(host: EndpointHost, op: Operation, request: Request) {
  const deadline = Date.now() + deadlineMs(op);
  const { headers } = request;
  const port = host.port();
  if (
    "origin" in headers ||
    ("sec-fetch-site" in headers && headers["sec-fetch-site"] !== "none") ||
    !["127.0.0.1", "localhost", "[::1]"].some((name) => headers.host === name + ":" + port)
  )
    throw new BridgeError(403, "FORBIDDEN");
  const media = headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (media !== MEDIA || request.data == null) throw new BridgeError(400, "INVALID_CONTENT_TYPE");
  const raw = headers["content-length"] ?? "";
  if (!/^\d+$/u.test(raw) || Number(raw) === 0) throw new BridgeError(400, "INVALID_INPUT");
  const length = Number(raw);
  if (length > 262144) throw new BridgeError(400, "INPUT_TOO_LARGE");
  let text: string;
  try {
    text = host.decode(request.data, length);
  } catch {
    throw new BridgeError(400, "INVALID_INPUT");
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BridgeError(400, "INVALID_JSON");
  }
  if (!body || Array.isArray(body) || typeof body !== "object" || typeof body.auth !== "string")
    throw new BridgeError(400, "INVALID_INPUT");
  if (!matches(body.auth, host.token())) throw new BridgeError(403, "FORBIDDEN");
  const input = inputs[op].safeParse(body.input);
  if (!input.success) {
    if (op === "read") {
      const combination = input.error.issues.find(
        (issue) => issue.code === "custom" && issue.path.length === 0,
      );
      if (combination) throw new BridgeError(400, "INVALID_INPUT", { reason: combination.message });
    }
    throw new BridgeError(400, "INVALID_INPUT", {
      paths: input.error.issues.map((issue) => issue.path),
    });
  }
  if (Date.now() >= deadline) throw new BridgeError(409, "DEADLINE_EXCEEDED");
  // The operation selected the Zod schema above. Keep that association in the host dispatch.
  const wait: NavigationWait = {};
  const dispatch = (
    op === "navigate" ? [op, input.data, deadline, wait] : [op, input.data, deadline]
  ) as Dispatch;
  // The scan races its native awaits and returns coverage when its deadline expires.
  if (op === "search") return response(200, await host.run(...dispatch));
  const result = await beforeDeadline(host.run(...dispatch), deadline, wait);
  if (!wait.dispatched && Date.now() >= deadline) throw new BridgeError(409, "DEADLINE_EXCEEDED");
  return response(200, result);
}

function expectedError(error: unknown) {
  if (!(error instanceof BridgeError) || error.code === "INTERNAL") throw error;
  if (error.code === "FORBIDDEN")
    return response(403, { error: { code: "FORBIDDEN", message: "Forbidden" } });
  return response(error.status, {
    error: { code: error.code, message: error.code, details: error.details },
  });
}

// Error names and stack headers can contain document data. Only emit known class names
// and numeric coordinates from a frame in the exact script loaded by bootstrap.
const errorNames = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
  "InternalError",
  "SecurityError",
  "InvalidStateError",
  "NotFoundError",
  "NotAllowedError",
  "DataCloneError",
  "NS_ERROR_FAILURE",
  "NS_ERROR_NOT_AVAILABLE",
  "NS_ERROR_UNEXPECTED",
]);
function diagnostic(error: unknown, bundleURL: string): string {
  let name = "UnknownError";
  try {
    const native = error as { name?: unknown; stack?: unknown } | null;
    const rawName = native?.name;
    if (typeof rawName === "string" && errorNames.has(rawName)) name = rawName;
    const stack = native?.stack;
    if (typeof stack === "string") {
      for (const line of stack.split("\n")) {
        const at = line.lastIndexOf(bundleURL);
        if (at < 0) continue;
        const prefix = line.slice(0, at);
        // Firefox subscript-loader frames can contain a chain of script URLs.
        if (!prefix.endsWith("@") && !prefix.endsWith(" -> ") && !/^\s*at (?:.*\()?$/u.test(prefix))
          continue;
        const coords = /^:(\d{1,10}):(\d{1,10})\)?$/u.exec(line.slice(at + bundleURL.length));
        if (coords) return `INTERNAL ${name} bridge.js:${coords[1]}:${coords[2]}`;
      }
    }
  } catch {
    /* A dead wrapper can throw even when inspecting its name or stack. */
  }
  return `INTERNAL ${name}`;
}

export function register(registry: Registry, host: EndpointHost) {
  const owned: Registry = {};
  for (const op of Object.keys(inputs) as Operation[]) {
    const path = PREFIX + op;
    if (path in registry) throw new Error("ROUTE_CONFLICT");
    owned[path] = class {
      supportedMethods = ["POST"];
      supportedDataTypes = [MEDIA];
      async init(request: Request): Promise<Result> {
        try {
          return await handle(host, op, request).catch(expectedError);
        } catch (error) {
          try {
            host.log(diagnostic(error, host.bundleURL));
          } catch {
            /* The HTTP callback must still complete if logging fails. */
          }
          return response(500, { error: { code: "INTERNAL", message: "Internal error" } });
        }
      }
    };
  }
  function unregister() {
    for (const [path, ctor] of Object.entries(owned)) if (registry[path] === ctor) delete registry[path];
  }
  try {
    Object.assign(registry, owned);
  } catch (e) {
    unregister();
    throw e;
  }
  return unregister;
}
