export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const LONG_RUNNING_ROUTES: Array<{ method: string; path: string }> = [
  { method: "POST", path: "/runs" },
  { method: "POST", path: "/comparisons" },
  { method: "POST", path: "/providers/test" },
  { method: "POST", path: "/workers/register" },
];

export function resolveRequestTimeoutMs(
  endpoint: string,
  override?: number,
  method = "GET"
): number {
  if (typeof override === "number") return override;
  const upperMethod = method.toUpperCase();
  const cleanPath = endpoint.split("?", 1)[0];
  if (
    LONG_RUNNING_ROUTES.some(
      (route) => route.method === upperMethod && cleanPath === route.path
    )
  ) {
    return 0;
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

export async function fetchWithTimeout(
  url: string,
  options: RequestInit & { timeoutMs?: number },
  endpoint: string,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const { timeoutMs: timeoutOverride, signal: callerSignal, ...fetchOptions } = options;
  const method = (fetchOptions.method || "GET").toUpperCase();
  const timeoutMs = resolveRequestTimeoutMs(endpoint, timeoutOverride, method);
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  let signal: AbortSignal | undefined = callerSignal ?? undefined;

  if (timeoutMs > 0) {
    controller = new AbortController();
    signal = controller.signal;
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller?.abort(callerSignal.reason);
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      controller?.abort(new Error(`Request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  }

  try {
    return await fetchImpl(url, { ...fetchOptions, signal });
  } finally {
    if (timer) clearTimeout(timer);
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
}
