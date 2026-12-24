export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const LONG_RUNNING_PREFIXES = [
  "/runs",
  "/comparisons",
  "/providers/test",
  "/workers/register",
];

export function resolveRequestTimeoutMs(endpoint: string, override?: number): number {
  if (typeof override === "number") return override;
  if (LONG_RUNNING_PREFIXES.some((prefix) => endpoint.startsWith(prefix))) {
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
  const timeoutMs = resolveRequestTimeoutMs(endpoint, timeoutOverride);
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
