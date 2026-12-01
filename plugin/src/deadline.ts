import { BridgeError } from "@zotero-reader-bridge/shared";
export interface NavigationWait {
  dispatched?: boolean;
  stage?: "readiness" | "layout";
}
export function deadlineError(wait?: NavigationWait) {
  if (wait?.stage === "readiness") return new BridgeError(409, "READER_TIMEOUT");
  if (wait?.stage === "layout")
    return new BridgeError(409, "NOT_DISPATCHED", { reason: "not-laid-out" });
  return new BridgeError(409, "DEADLINE_EXCEEDED");
}
export async function beforeDeadline<T>(work: Promise<T>, deadline: number, wait?: NavigationWait) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            // Once navigate has issued the native call, its bounded verification owns the result.
            if (!wait?.dispatched) reject(deadlineError(wait));
          },
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
