import { NetworkError, ErrorCode } from "../core/errors";
import { fetch as undiciFetch } from "undici";
import { getCodexProxyDispatcher } from "../infrastructure/config/proxyEnvironment";
import { ACCOUNT_CHECK_URL, QUOTA_USAGE_URL, SUBSCRIPTION_ACCOUNTS_CHECK_URL, SUBSCRIPTIONS_URL, TOKEN_ENDPOINT } from "../infrastructure/config/apiEndpoints";

const DEFAULT_FETCH_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_DELAYS_MS = [300, 800, 1500] as const;

const ACCOUNT_READ_ENDPOINTS = new Set<string>([
  ACCOUNT_CHECK_URL, QUOTA_USAGE_URL, SUBSCRIPTION_ACCOUNTS_CHECK_URL, SUBSCRIPTIONS_URL
]);
let developmentAccountFetch: typeof fetch | undefined;

export function setDevelopmentAccountFetch(transport: typeof fetch | undefined): void {
  developmentAccountFetch = transport;
}

function isDevelopmentAccountRequest(input: string, init: RequestInit): boolean {
  if (init.method === "GET") {
    return ACCOUNT_READ_ENDPOINTS.has(input.split("?")[0]!);
  }
  return input === TOKEN_ENDPOINT && init.method === "POST" && typeof init.body === "string" &&
    new URLSearchParams(init.body).get("grant_type") === "authorization_code";
}

export interface RetryWithBackoffOptions<T> {
  delaysMs?: readonly number[];
  shouldRetryError?: (error: unknown) => boolean;
  shouldRetryResult?: (result: T) => boolean;
  /** Override a retriable result's delay. An undefined override stops retrying that result. */
  resultRetryDelayMs?: (result: T, defaultDelayMs: number) => number | undefined;
}

interface FetchWithTimeoutOptions {
  /** Observe headers immediately. Returning true keeps this HTTP status and headers if reading the body fails. */
  onHeaders?: (response: Pick<Response, "status" | "headers">) => boolean;
}

export async function fetchWithTimeout(
  input: string | URL | globalThis.Request,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  timeoutLabel = "Request",
  options: FetchWithTimeoutOptions = {}
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init.signal ?? (input instanceof Request ? input.signal : undefined);
  callerSignal?.throwIfAborted();
  const cancel = (): void => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", cancel, { once: true });
  let timedOut = false;
  let phase = "headers";
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const dispatcher = getCodexProxyDispatcher();
    let response: Response;
    if (dispatcher) {
      response = (await undiciFetch(
        input as Parameters<typeof undiciFetch>[0],
        {
          ...init,
          signal: controller.signal,
          dispatcher
        } as Parameters<typeof undiciFetch>[1]
      )) as unknown as Response;
    } else if (developmentAccountFetch && typeof input === "string" && isDevelopmentAccountRequest(input, init)) {
      // Never send browser session cookies alongside the selected workspace's bearer token.
      const accountRequest: RequestInit & { cache: "no-store" } = {
        ...init, credentials: "omit", cache: "no-store", signal: controller.signal,
        ...(input === TOKEN_ENDPOINT ? { redirect: "error" as const } : {})
      };
      response = await developmentAccountFetch(input, accountRequest);
    } else {
      response = await fetch(input, { ...init, signal: controller.signal });
    }
    // These endpoints return finite JSON/text bodies. Keep the deadline through consumption.
    phase = "body";
    const preserveHeaders = options.onHeaders?.(response);
    let body: ArrayBuffer | null = null;
    try {
      if (response.body) {
        body = await response.arrayBuffer();
      }
    } catch (error) {
      if (!preserveHeaders || callerSignal?.aborted) {
        throw error;
      }
    }
    const buffered = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
    Object.defineProperties(buffered, {
      url: { value: response.url },
      redirected: { value: response.redirected },
      type: { value: response.type }
    });
    return buffered;
  } catch (error) {
    if (timedOut) {
      throw new NetworkError(`${timeoutLabel} timed out after ${Math.round(timeoutMs / 1000)}s`, {
        code: ErrorCode.NETWORK_ERROR,
        cause: error,
        context: { timeoutMs, timeoutLabel, phase }
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", cancel);
  }
}

export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryWithBackoffOptions<T> = {}
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const result = await operation();
      if (attempt < delays.length && options.shouldRetryResult?.(result)) {
        const defaultDelay = delays[attempt]!;
        const delay = options.resultRetryDelayMs ? options.resultRetryDelayMs(result, defaultDelay) : defaultDelay;
        if (delay !== undefined) {
          await sleep(delay);
          continue;
        }
      }
      return result;
    } catch (error) {
      lastError = error;
      if (attempt >= delays.length || !options.shouldRetryError?.(error)) {
        throw error;
      }
      await sleep(delays[attempt]!);
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Retry operation failed");
}

export function isRetriableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function isRetriableNetworkError(error: unknown): boolean {
  if (error instanceof NetworkError) {
    return true;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  const normalized = error.message.toLowerCase();
  return (
    error.name === "TypeError" ||
    normalized.includes("network") ||
    normalized.includes("fetch failed") ||
    normalized.includes("timed out") ||
    normalized.includes("timeout") ||
    normalized.includes("econnreset") ||
    normalized.includes("socket") ||
    normalized.includes("enotfound") ||
    normalized.includes("temporarily unavailable")
  );
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}
