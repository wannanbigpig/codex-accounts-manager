import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_CHECK_URL, QUOTA_USAGE_URL, SUBSCRIPTION_ACCOUNTS_CHECK_URL, TOKEN_ENDPOINT } from "../src/infrastructure/config/apiEndpoints";
import { configureCodexProxyEnvironment, disposeCodexProxyEnvironment } from "../src/infrastructure/config/proxyEnvironment";
import { fetchWithTimeout, setDevelopmentAccountFetch } from "../src/utils/network";

afterEach(() => {
  setDevelopmentAccountFetch(undefined);
  disposeCodexProxyEnvironment();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("development host account requests", () => {
  it("avoids host fetch preflight for profile and usage while keeping headers, cancellation and 429 handling", async () => {
    const host = vi.fn(() => { throw new Error("host fetch blocked before dispatch"); });
    vi.stubGlobal("fetch", host);
    const transport = vi.fn(async () => Response.json({ ok: true }, { status: 429, headers: { "retry-after": "42" } }));
    setDevelopmentAccountFetch(transport);
    const headers = new Headers({ Authorization: "Bearer fixture", "ChatGPT-Account-Id": "personal" });
    const onHeaders = vi.fn(() => true);
    for (const url of [ACCOUNT_CHECK_URL, QUOTA_USAGE_URL, SUBSCRIPTION_ACCOUNTS_CHECK_URL + "?timezone_offset_min=0"]) {
      const response = await fetchWithTimeout(url, { method: "GET", headers }, 1000, "account", { onHeaders });
      expect(transport).toHaveBeenCalledWith(url, expect.objectContaining({
        headers, signal: expect.any(AbortSignal), credentials: "omit", cache: "no-store"
      }));
      expect(response.headers.get("retry-after")).toBe("42");
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(onHeaders).toHaveBeenCalledTimes(3);
    expect(host).not.toHaveBeenCalled();
  });

  it("cancels the in-flight account request when the import is cancelled", async () => {
    const controller = new AbortController();
    setDevelopmentAccountFetch((_input, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const pending = fetchWithTimeout(ACCOUNT_CHECK_URL, { method: "GET", signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps the normal host transport outside development and for other requests", async () => {
    const host = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", host);
    await fetchWithTimeout(QUOTA_USAGE_URL, { method: "GET" });
    const transport = vi.fn();
    setDevelopmentAccountFetch(transport);
    await fetchWithTimeout(QUOTA_USAGE_URL, { method: "POST" });
    await fetchWithTimeout("https://example.test/backend-api/wham/usage", { method: "GET" });
    expect(host).toHaveBeenCalledTimes(3);
    expect(transport).not.toHaveBeenCalled();
  });

  it("does not bypass a rejected proxy even in development", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transport = vi.fn();
    setDevelopmentAccountFetch(transport);
    configureCodexProxyEnvironment({ httpsProxy: "socks5://localhost:7890" });
    await expect(fetchWithTimeout(QUOTA_USAGE_URL, { method: "GET" })).rejects.toThrow("unsupported socks5:");
    expect(transport).not.toHaveBeenCalled();
  });

  it("can finish the browser callback without changing the token renewal transport", async () => {
    const host = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", host);
    const transport = vi.fn(async () => Response.json({}));
    setDevelopmentAccountFetch(transport);
    const body = "grant_type=authorization_code&code=fixture";
    await fetchWithTimeout(TOKEN_ENDPOINT, { method: "POST", body });
    await fetchWithTimeout(TOKEN_ENDPOINT, { method: "POST", body: JSON.stringify({ grant_type: "refresh_token" }) });
    expect(transport).toHaveBeenCalledExactlyOnceWith(TOKEN_ENDPOINT, expect.objectContaining({
      body, credentials: "omit", redirect: "error"
    }));
    expect(host).toHaveBeenCalledTimes(1);
  });
});
