import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { CodexAuthFile, CodexTokens } from "../src/core/types";
import { buildAccountStorageId, readCurrentAuthAccountStorageId } from "../src/utils/accountIdentity";

const fixtureHome = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: () => fixtureHome() ?? actual.homedir() };
});

const { refresh, readAuth, writeAuth, authPath } = vi.hoisted(() => ({
  refresh: vi.fn(),
  readAuth: vi.fn(),
  writeAuth: vi.fn(),
  authPath: vi.fn()
}));
const lockRequested = vi.hoisted(() => vi.fn<(key: string) => void>());
const afterMirrorSnapshot = vi.hoisted(() => vi.fn<(entryCount: number) => Promise<void>>());
vi.mock("../src/storage/aideckCodexStorage", async (original) => {
  const actual = await original<typeof import("../src/storage/aideckCodexStorage")>();
  return {
    ...actual,
    listAideckCodexSharedAccounts: async () => {
      const entries = await actual.listAideckCodexSharedAccounts();
      await afterMirrorSnapshot(entries.length);
      return entries;
    }
  };
});
vi.mock("../src/storage/credentialLocks", async (original) => {
  const actual = await original<typeof import("../src/storage/credentialLocks")>();
  const withCredentialLock: typeof actual.withCredentialLock = (lockDirectory, key, operation) => {
    lockRequested(key);
    return actual.withCredentialLock(lockDirectory, key, operation);
  };
  return { ...actual, withCredentialLock };
});
vi.mock("../src/auth/oauth", async (original) => ({
  ...(await original<typeof import("../src/auth/oauth")>()),
  loginWithOAuth: vi.fn(),
  refreshTokens: refresh
}));
import { loginWithOAuth } from "../src/auth/oauth";
vi.mock("../src/codex", async (original) => ({
  ...(await original<typeof import("../src/codex")>()),
  getAuthJsonPath: authPath,
  readAuthFile: readAuth,
  writeAuthFile: writeAuth
}));
vi.mock("../src/services/profile", () => ({ fetchRemoteAccountProfile: vi.fn(async () => undefined) }));
import { fetchRemoteAccountProfile } from "../src/services/profile";
import { AccountsCommandService } from "../src/application/accounts/commandService";
import { WorkbenchRefreshCoordinator } from "../src/presentation/workbench/refreshCoordinator";
import { getCommandCopy, getLocalAccountCopy, t } from "../src/utils";
import { AccountsRepository } from "../src/storage";
import { getAideckCodexAccountFilePath, mirrorAideckCodexAccount, readAideckCodexTokens } from "../src/storage/aideckCodexStorage";
import { refreshSingleQuota } from "../src/application/accounts/quota";
import { readQuotaHistory } from "../src/domain/quotaHistory";
import { QUOTA_USAGE_URL, RESET_CREDITS_URL } from "../src/infrastructure/config/apiEndpoints";

let directory: string;
let previousRoot: string | undefined;
let context: vscode.ExtensionContext;
let secrets: Map<string, string>;
const repositories: AccountsRepository[] = [];
function tokens(label: string, expired = false, account = "fixture", issuedAt?: number): CodexTokens {
  const payload = Buffer.from(
    JSON.stringify({
      email: `${account}@example.test`,
      iat: issuedAt,
      exp: Math.floor(Date.now() / 1000) + (expired ? -60 : 3_600),
      "https://api.openai.com/auth": { chatgpt_account_id: `acct-${account}` }
    })
  ).toString("base64url");
  return {
    idToken: `header.${payload}.${label}`,
    accessToken: `header.${payload}.${label}`,
    refreshToken: `fixture-${label}`,
    accountId: `acct-${account}`
  };
}
function repository(profile = context): AccountsRepository {
  const repo = new AccountsRepository(profile);
  repositories.push(repo);
  return repo;
}
function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function pauseCredentialRead() {
  const entered = defer<void>();
  const resume = defer<void>();
  const repo = repository({
    ...context,
    secrets: {
      ...context.secrets,
      get: async (key) => {
        entered.resolve();
        await resume.promise;
        return secrets.get(key);
      }
    }
  });
  return { repo, entered: entered.promise, resume: resume.resolve };
}

function pauseAfterSecretDeletion() {
  const deleted = defer<void>();
  const resume = defer<void>();
  const repo = repository({
    ...context,
    secrets: {
      ...context.secrets,
      delete: async (key) => {
        secrets.delete(key);
        deleted.resolve();
        await resume.promise;
      }
    }
  });
  return { repo, deleted: deleted.promise, resume: resume.resolve };
}

async function seedAccountForTokens(credentials: CodexTokens) {
  const saved = (await repository().getAccount("fixture"))!;
  const account = { ...saved, id: buildAccountStorageId(saved.email, credentials.accountId, undefined) };
  await fs.writeFile(
    path.join(directory, "accounts-index.json"),
    JSON.stringify({ currentAccountId: account.id, accounts: [account] })
  );
  secrets.set(`codex.account.${account.id}`, JSON.stringify(credentials));
  return account;
}

function authForTokens(credentials: CodexTokens): CodexAuthFile {
  return {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: credentials.idToken,
      access_token: credentials.accessToken,
      refresh_token: credentials.refreshToken,
      account_id: credentials.accountId
    }
  };
}

function mockPersistedAuth(credentials: CodexTokens): () => CodexAuthFile {
  let disk = authForTokens(credentials);
  readAuth.mockImplementation(async () => disk);
  writeAuth.mockImplementation(async (next: CodexTokens) => {
    disk = authForTokens(next);
  });
  return () => disk;
}

beforeEach(async () => {
  vi.clearAllMocks();
  afterMirrorSnapshot.mockReset();
  readAuth.mockResolvedValue(undefined);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-token-authority-"));
  fixtureHome.mockReturnValue(directory);
  authPath.mockReturnValue(path.join(directory, "auth.json"));
  writeAuth.mockResolvedValue(undefined);
  previousRoot = process.env.AIDECK_DATA_DIR;
  process.env.AIDECK_DATA_DIR = path.join(directory, "mirror");
  secrets = new Map([["codex.account.fixture", JSON.stringify(tokens("original", true))]]);
  context = {
    globalStorageUri: { fsPath: directory },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => {
        secrets.set(key, value);
      },
      delete: async (key: string) => {
        secrets.delete(key);
      }
    }
  } as unknown as vscode.ExtensionContext;
  await fs.writeFile(
    path.join(directory, "accounts-index.json"),
    JSON.stringify({
      currentAccountId: "fixture",
      accounts: [
        {
          id: "fixture",
          email: "fixture@example.test",
          accountId: "acct-fixture",
          isActive: true,
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: "backup",
          email: "backup@example.test",
          accountId: "acct-backup",
          isActive: false,
          createdAt: 1,
          updatedAt: 1
        }
      ]
    })
  );
});
afterEach(async () => {
  repositories.splice(0).forEach((repo) => repo.dispose());
  if (previousRoot === undefined) {
    delete process.env.AIDECK_DATA_DIR;
  } else {
    process.env.AIDECK_DATA_DIR = previousRoot;
  }
  await fs.rm(directory, { recursive: true, force: true });
});
describe("current auth import and quota", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function commands() {
    const owner = repository();
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    vi.spyOn(owner, "refreshResetCreditInventory").mockResolvedValue(undefined);
    const view = { refresh: vi.fn(), markObservedAuthIdentity: vi.fn() };
    const service = new AccountsCommandService(context, owner, view);
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } }));
    return { owner, view, service, request };
  }

  it("finishes a current import even if the optional profile request ignores cancellation", async () => {
    const { owner, service, request } = commands();
    mockPersistedAuth(tokens("local", false, "personal"));
    const profile = defer<undefined>();
    vi.mocked(fetchRemoteAccountProfile).mockReturnValueOnce(profile.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const importing = service.importCurrentAuth();
    await vi.waitFor(() => expect(fetchRemoteAccountProfile).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(8_000);
    try {
      expect(vi.mocked(fetchRemoteAccountProfile).mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      await importing;
      expect((await owner.listAccounts()).find((item) => item.isActive)?.quotaSummary?.hourlyPercentage).toBe(80);
    } finally {
      profile.resolve(undefined);
      await importing;
    }
  });

  it("releases the current import while a slow quota request finishes in the background", async () => {
    const credentials = tokens("local", false, "personal");
    mockPersistedAuth(credentials);
    const { owner, service, request } = commands();
    const pending = defer<Response>();
    request.mockReturnValueOnce(pending.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const finished = vi.fn();
    const importing = service.importCurrentAuth().then(finished);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(15_000);
    try {
      expect(finished).toHaveBeenCalledOnce();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
        t()("message.importedQuotaPending", { email: "personal@example.test" })
      );
      expect((await owner.listAccounts()).find((item) => item.isActive)?.quotaSummary).toBeUndefined();
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    } finally {
      pending.resolve(Response.json({ account_id: credentials.accountId, plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } }));
      await importing;
    }
    await vi.waitFor(() => expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      getCommandCopy().importedAndRefreshed("personal@example.test")
    ));
    expect((await owner.listAccounts()).find((item) => item.isActive)?.quotaSummary?.hourlyPercentage).toBe(80);
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([false, true])("does not keep import pending for a reload notification (first run: %s)", async (firstRun) => {
    if (firstRun) {
      await fs.writeFile(path.join(directory, "accounts-index.json"), JSON.stringify({ accounts: [] }));
    }
    mockPersistedAuth(tokens("local", false, "personal"));
    const { owner, service, view, request } = commands();
    request.mockResolvedValueOnce(Response.json({ account_id: "acct-business", plan_type: "business" }));
    const choice = defer<string>();
    const copy = getCommandCopy();
    const local = getLocalAccountCopy();
    const notify = vi.mocked(vscode.window.showInformationMessage);
    if (firstRun) {
      notify.mockResolvedValueOnce(local.action as never);
    }
    notify.mockReturnValueOnce(choice.promise as never);
    const coordinator = new WorkbenchRefreshCoordinator(context, owner, {} as never);
    const finished = vi.fn();
    const importing = (firstRun ? coordinator.promptImportCurrentAccountIfNeeded(view) : service.importCurrentAuth()).then(finished);
    try {
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(
        copy.switchedAndAskReload("personal@example.test"), copy.reloadNow, copy.later
      ));
      expect(finished).toHaveBeenCalledOnce();
      expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    } finally {
      choice.resolve(copy.reloadNow);
      await importing;
      coordinator.dispose();
    }
    await vi.waitFor(() => expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.reloadWindow"));
  });

  it.each([402, 429])("preserves HTTP %i through failed renewal and subsequent token recovery", async (statusCode) => {
    const active = tokens("active");
    mockPersistedAuth(active);
    secrets.set("codex.account.fixture", JSON.stringify(active));
    secrets.set("codex.account.backup", JSON.stringify(tokens("expired", true, "backup")));
    const { owner, service, request } = commands();
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback: unknown) => key === "autoSwitchEnabled" ? true : fallback
    } as never);
    const error = { statusCode, timestamp: 1, message: "blocked",
      ...(statusCode === 429 ? { retryAt: Date.now() + 600_000 } : { code: "deactivated_workspace" }) };
    await owner.updateQuota("backup", {
      hourlyPercentage: 90, weeklyPercentage: 85, weeklyWindowPresent: true, weeklyWindowMinutes: 10080
    }, error);
    const backup = (await owner.getAccount("backup"))!;
    refresh.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await service.refreshQuota(backup)).toBe(false);
    refresh.mockResolvedValueOnce(tokens("renewed", false, "backup"));
    await owner.getFreshTokens("backup");
    if (statusCode === 429) {
      expect(await service.refreshQuota(backup)).toBe(false);
      expect(request).not.toHaveBeenCalled();
    } else {
      request.mockResolvedValueOnce(Response.json({
        rate_limit: { primary_window: { used_percent: 95, limit_window_seconds: 604800 } }
      }));
      expect(await service.refreshQuota(await owner.getAccount("fixture"))).toBe(true);
      expect(writeAuth).not.toHaveBeenCalled();
    }
    expect((await owner.getAccount("backup"))?.quotaError).toMatchObject(error);
  });

  it("discards a late failure after a successful reimport using identical credentials", async () => {
    const credentials = tokens("local");
    const saved = await seedAccountForTokens(credentials);
    mockPersistedAuth(credentials);
    const { owner, service, request } = commands();
    const pending = defer<Response>();
    request.mockReturnValueOnce(pending.promise);
    const old = service.refreshQuota(saved);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await service.importCurrentAuth();
    pending.reject(new Error("offline"));
    expect(await old).toBe(false);
    const latest = await owner.getAccount(saved.id);
    expect(latest?.quotaSummary?.hourlyPercentage).toBe(80);
    expect(latest?.quotaError).toBeUndefined();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it("skips the import reload prompt if another account was activated while usage was pending", async () => {
    const imported = tokens("local", false, "personal");
    mockPersistedAuth(imported);
    secrets.set("codex.account.backup", JSON.stringify(tokens("other", false, "backup")));
    const { owner, service, request } = commands();
    const pending = defer<Response>();
    request.mockReturnValueOnce(pending.promise);
    const importing = service.importCurrentAuth();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await owner.switchAccount("backup");
    pending.reject(new Error("offline"));
    await importing;
    expect((await owner.getAccount("backup"))?.isActive).toBe(true);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])("checks the live auth file before prompting to reload (still current: %s)", async (current) => {
    const imported = tokens("local", false, "personal");
    mockPersistedAuth(imported);
    const { service, request } = commands();
    request.mockImplementationOnce(async () => {
      if (!current) {
        mockPersistedAuth(tokens("external", false, "other"));
      }
      return Response.json({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } });
    });
    await service.importCurrentAuth();
    const copy = getCommandCopy();
    const prompt = copy.switchedAndAskReload("personal@example.test");
    expect(vi.mocked(vscode.window.showInformationMessage).mock.calls.some(([message]) => message === prompt)).toBe(current);
  });

  function workspaceToken(plan: string, issuedAt: number, user = "same-user") {
    const payload = {
      email: "same@example.test", iat: issuedAt, exp: issuedAt + 3600,
      "https://api.openai.com/auth": {
        chatgpt_user_id: user, chatgpt_account_id: "acct-" + plan, chatgpt_plan_type: plan
      }
    };
    return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.test`;
  }

  it.each([["plus", "team"], ["team", "plus"]])(
    "imports a later %s access token independently of an expired %s identity, including after restart",
    async (plan, stale) => {
      const now = Math.floor(Date.now() / 1000);
      const previous = workspaceToken(stale, now - 200);
      const { owner, service, request } = commands();
      const saved = await owner.upsertFromTokens({ idToken: previous, accessToken: previous, accountId: "acct-" + stale });
      const oldSecret = secrets.get("codex.account." + saved.id);
      const mixed = {
        idToken: workspaceToken(stale, now - 7200), accessToken: workspaceToken(plan, now - 100),
        accountId: "acct-" + stale, refreshToken: "rotated"
      };
      const disk = mockPersistedAuth(mixed);
      const expected = "acct-" + plan;
      const id = buildAccountStorageId("same@example.test", expected);
      const usage = () => Response.json({
        user_id: "same-user", account_id: expected, plan_type: plan,
        rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } }
      });
      request.mockImplementation(async () => usage());
      await owner.syncActiveAccountFromAuthFile();
      expect(secrets.get("codex.account." + saved.id)).toEqual(oldSecret);
      await service.importCurrentAuth();
      const active = (await owner.listAccounts()).find(item => item.isActive)!;
      expect(active).toMatchObject({ id, accountId: expected, planType: plan === "team" ? "business" : "plus" });
      expect(active.quotaSummary?.hourlyPercentage).toBe(88);
      expect(active.quotaError).toBeUndefined();
      expect(fetchRemoteAccountProfile).toHaveBeenCalledWith(expect.objectContaining({ accountId: expected }), expect.anything());
      expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("ChatGPT-Account-Id")).toBe(expected);
      expect(disk()).toEqual(authForTokens(mixed));
      expect(writeAuth).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect((await readAideckCodexTokens(id))?.accountId).toBe(expected);
      const restarted = repository();
      await restarted.init();
      expect(await readCurrentAuthAccountStorageId(await restarted.listAccounts())).toBe(id);
      expect((await restarted.getAccount(id))?.isActive).toBe(true);
      expect((await restarted.getTokens(id))?.accountId).toBe(expected);
      expect(secrets.get("codex.account." + saved.id)).toEqual(oldSecret);
      expect(await service.refreshQuota(active)).toBe(true);
      await owner.switchAccount(saved.id);
      expect(disk().tokens?.access_token).toBe(previous);
      await owner.switchAccount(id);
      expect(disk().tokens?.account_id).toBe(expected);
      expect(await readCurrentAuthAccountStorageId(await owner.listAccounts())).toBe(id);
    }
  );

  it("still renews saved credentials when the old ID token cannot provide workspace evidence", async () => {
    secrets.set("codex.account.fixture", JSON.stringify({ ...tokens("original", true), idToken: "unreadable" }));
    const renewed = tokens("renewed");
    refresh.mockResolvedValueOnce(renewed);
    await expect(repository().getFreshTokens("fixture")).resolves.toEqual(renewed);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("does not switch back to or rotate a legacy Personal entry holding the Team grant", async () => {
    const now = Math.floor(Date.now() / 1000);
    const mixed = {
      idToken: workspaceToken("plus", now - 7200), accessToken: workspaceToken("team", now - 100),
      accountId: "acct-plus", refreshToken: "shared-grant"
    };
    const disk = mockPersistedAuth(mixed);
    const { owner } = commands();
    const legacy = await owner.upsertFromTokens(mixed);
    const imported = await owner.importCurrentAuth();
    expect(imported.id).not.toBe(legacy.id);
    await expect(owner.switchAccount(legacy.id)).rejects.toThrow(/workspace/i);
    await expect(owner.getFreshTokens(legacy.id, { force: true })).rejects.toThrow(/workspace/i);
    expect(refresh).not.toHaveBeenCalled();
    expect(writeAuth).not.toHaveBeenCalled();
    expect(disk()).toEqual(authForTokens(mixed));
    expect((await owner.getAccount(imported.id))?.isActive).toBe(true);
  });

  it("recovers a legacy Personal card without replacing the current Business login", async () => {
    const now = Math.floor(Date.now() / 1000);
    const mixed = {
      idToken: workspaceToken("plus", now - 7200), accessToken: workspaceToken("team", now - 100),
      accountId: "acct-plus"
    };
    const disk = mockPersistedAuth(mixed);
    const { owner, service, request } = commands();
    const legacy = await owner.upsertFromTokens(mixed);
    const business = await owner.importCurrentAuth();
    const failed = { ...legacy, quotaError: { code: "workspace_identity_mismatch", message: "mismatch", timestamp: now } };
    const team = mixed.accessToken;
    vi.mocked(loginWithOAuth).mockResolvedValueOnce({ idToken: team, accessToken: team });
    await expect(service.reauthorizeAccount(failed)).rejects.toThrow(/different Codex user or workspace/);
    expect(request).not.toHaveBeenCalled();
    const plus = workspaceToken("plus", now);
    vi.mocked(loginWithOAuth).mockResolvedValueOnce({ idToken: plus, accessToken: plus });
    request.mockResolvedValueOnce(Response.json({
      account_id: "acct-plus", plan_type: "plus", user_id: "same-user",
      rate_limit: { primary_window: { used_percent: 17, limit_window_seconds: 18000 } }
    }));
    await service.reauthorizeAccount(failed);
    await owner.syncActiveAccountFromAuthFile();
    expect((await owner.getAccount(legacy.id))?.quotaSummary?.hourlyPercentage).toBe(83);
    expect((await owner.getTokens(legacy.id))?.accessToken).toBe(plus);
    expect((await owner.getAccount(business.id))?.isActive).toBe(true);
    expect((await owner.getTokens(business.id))?.accessToken).toBe(team);
    expect(writeAuth).not.toHaveBeenCalled();
    expect(disk()).toEqual(authForTokens(mixed));
  });

  it.each(["another-user", "overlapping-grants"])("does not infer a new workspace for %s", async (reason) => {
    const now = Math.floor(Date.now() / 1000);
    mockPersistedAuth({
      idToken: workspaceToken("plus", now - (reason === "another-user" ? 7200 : 1800)),
      accessToken: workspaceToken("team", now - 100, reason === "another-user" ? "other" : "same-user"),
      accountId: "acct-plus"
    });
    expect(await readCurrentAuthAccountStorageId()).toBe(buildAccountStorageId("same@example.test", "acct-plus"));
  });

  it("keeps Team usage out of a Personal import and accepts verified Plus usage on recovery", async () => {
    const personal = tokens("personal", false, "personal");
    mockPersistedAuth({ ...personal, accessToken: tokens("team", false, "team").accessToken });
    const { owner, service, request } = commands();
    vi.mocked(fetchRemoteAccountProfile).mockResolvedValueOnce({
      accountId: personal.accountId, accountStructure: "personal", planType: "plus"
    });
    const rate_limit = { primary_window: { used_percent: 20, limit_window_seconds: 18000 } };
    request.mockResolvedValueOnce(Response.json({ account_id: "acct-team", plan_type: "self_serve_business_prolite", rate_limit }));
    await service.importCurrentAuth();
    const saved = (await owner.listAccounts()).find((item) => item.isActive)!;
    expect(saved.quotaError?.code).toBe("workspace_identity_mismatch");
    expect(saved.quotaSummary).toBeUndefined();
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("ChatGPT-Account-Id")).toBe(personal.accountId);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringMatching(/reauthorize|重新授[权權]/i));
    vi.mocked(loginWithOAuth).mockResolvedValueOnce(personal);
    request.mockResolvedValueOnce(Response.json({ account_id: personal.accountId, plan_type: "plus", rate_limit }));
    await service.reauthorizeAccount(saved);
    expect(vi.mocked(loginWithOAuth).mock.calls[0]?.[1]).toBe(personal.accountId);
    expect(writeAuth).toHaveBeenCalledExactlyOnceWith(personal);
    const latest = await owner.getAccount(saved.id);
    expect(latest?.quotaError).toBeUndefined();
    expect(latest?.quotaSummary?.hourlyPercentage).toBe(80);
    expect(new Headers(request.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${personal.accessToken}`);
    request.mockResolvedValueOnce(Response.json({ account_id: personal.accountId, plan_type: "plus", rate_limit }));
    expect(await service.refreshQuota(saved)).toBe(true);
  });

  it("uses the renewal committed by another window during the profile lookup", async () => {
    const now = Math.floor(Date.now() / 1000);
    const old = tokens("old", false, "fixture", now - 300);
    const fresh = tokens("new", false, "fixture", now);
    const account = await seedAccountForTokens(old);
    const disk = mockPersistedAuth(old);
    const { owner, service, request } = commands();
    vi.mocked(fetchRemoteAccountProfile).mockImplementationOnce(async () => {
      refresh.mockResolvedValueOnce(fresh);
      await repository().getFreshTokens(account.id, { force: true });
      return undefined;
    });

    await service.importCurrentAuth();
    expect(disk().tokens?.access_token).toBe(fresh.accessToken);
    expect(await owner.getTokens(account.id, { bypassCache: true, syncExternal: false })).toEqual(fresh);
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${fresh.accessToken}`);
    expect((await owner.getAccount(account.id))?.quotaSummary?.hourlyPercentage).toBe(80);
  });

  it("does not save or mark an obsolete login when the user switches during import", async () => {
    const { owner, service, view, request } = commands();
    const original = tokens("original", false, "other");
    mockPersistedAuth(original);
    vi.mocked(fetchRemoteAccountProfile).mockImplementationOnce(async () => {
      mockPersistedAuth(tokens("switched", false, "backup"));
      return undefined;
    });
    await expect(service.importCurrentAuth()).rejects.toThrow(/auth.json/);
    expect(await owner.getTokens(buildAccountStorageId("other@example.test", original.accountId),
      { syncExternal: false })).toBeUndefined();
    expect(view.markObservedAuthIdentity).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(writeAuth).not.toHaveBeenCalled();
  });

  it("keeps a newer saved login when auth.json is older, and accepts a subsequent newer login", async () => {
    const now = Math.floor(Date.now() / 1000);
    const saved = tokens("saved", false, "fixture", now - 30);
    const account = await seedAccountForTokens(saved);
    const owner = repository();
    mockPersistedAuth(tokens("old", false, "fixture", now - 60));
    await owner.importCurrentAuth();
    expect(await owner.getTokens(account.id, { bypassCache: true })).toEqual(saved);
    const next = tokens("next", false, "fixture", now);
    mockPersistedAuth(next);
    await owner.importCurrentAuth();
    expect(await owner.getTokens(account.id, { bypassCache: true })).toEqual(next);
    expect(writeAuth).not.toHaveBeenCalled();
  });

  it.each(["plus", "business"])("imports and refreshes %s with an organization ID and no profile structure", async (plan) => {
    const base = tokens(plan, false, plan);
    const payload = JSON.parse(Buffer.from(base.idToken.split(".")[1]!, "base64url").toString());
    const org = `org_${plan}`;
    Object.assign(payload["https://api.openai.com/auth"], { organization_id: org, chatgpt_plan_type: plan });
    const jwt = `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture`;
    mockPersistedAuth({ ...base, idToken: jwt, accessToken: jwt });
    const { owner, service, request } = commands();
    request.mockImplementation(async () => Response.json({
      account_id: base.accountId, organization_id: org, plan_type: plan,
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } }
    }));
    await service.importCurrentAuth();
    const account = (await owner.listAccounts()).find((item) => item.isActive)!;
    expect(account.quotaSummary?.hourlyPercentage).toBe(80);
    expect(account.organizationId).toBe(org);
    expect(await service.refreshQuota(account)).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    request.mockResolvedValueOnce(Response.json({
      organization_id: "other", plan_type: plan,
      rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } }
    }));
    expect(await service.refreshQuota(account)).toBe(false);
    expect((await owner.getAccount(account.id))?.quotaError?.code).toBe("workspace_identity_mismatch");
  });

  it("publishes an imported account and reports partial success when renewal fails", async () => {
    mockPersistedAuth(tokens("expired", true, "expired"));
    const { owner, view, service, request } = commands();
    refresh.mockRejectedValueOnce(new Error("private OAuth response"));
    await service.importCurrentAuth();
    const saved = (await owner.listAccounts()).find((item) => item.isActive)!;
    expect(saved.email).toBe("expired@example.test");
    expect(saved.quotaError?.code).toBe("AUTH_REFRESH_FAILED");
    expect(saved.quotaError?.message).not.toContain("private OAuth response");
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      getCommandCopy().importedButQuotaFailed(saved.email, saved.quotaError!.message)
    );
    expect(view.refresh).toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(owner.refreshSubscriptionState).not.toHaveBeenCalled();
    expect(fetchRemoteAccountProfile).toHaveBeenCalledTimes(1);
  });

  it("keeps first-run binding successful and reports a quota request error separately", async () => {
    await fs.writeFile(path.join(directory, "accounts-index.json"), JSON.stringify({ accounts: [] }));
    mockPersistedAuth(tokens("local", false, "first"));
    const { owner, view, request } = commands();
    const copy = getLocalAccountCopy();
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(copy.action as never);
    request.mockRejectedValueOnce(new Error("offline"));
    const coordinator = new WorkbenchRefreshCoordinator(context, owner, {} as never);
    await coordinator.promptImportCurrentAccountIfNeeded(view);
    const [saved] = await owner.listAccounts();
    expect(saved?.isActive).toBe(true);
    expect(saved?.quotaError?.code).toBe("QUOTA_FETCH_FAILED");
    expect(view.markObservedAuthIdentity).toHaveBeenCalledWith(saved!.id);
    expect(view.refresh).toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(copy.partial(saved!.email, saved!.quotaError!.message));
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("keeps manual switching and single-account threshold switching after a quota failure", async () => {
    const active = tokens("active");
    const backup = tokens("backup", false, "backup");
    secrets.set("codex.account.fixture", JSON.stringify(active));
    secrets.set("codex.account.backup", JSON.stringify(backup));
    const disk = mockPersistedAuth(active);
    const { owner, service, request } = commands();
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback: unknown) => key === "autoSwitchEnabled" ? true : fallback
    } as never);
    const saved = (await owner.getAccount("fixture"))!;
    await owner.updateQuota("backup", {
      hourlyPercentage: 90, weeklyPercentage: 85, weeklyWindowPresent: true, weeklyWindowMinutes: 10080
    });
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await service.refreshQuota(saved)).toBe(false);
    expect(writeAuth).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json({
      rate_limit: { primary_window: { used_percent: 95, limit_window_seconds: 604800 } }
    }));
    expect(await service.refreshQuota(saved)).toBe(true);
    expect(disk().tokens?.access_token).toBe(backup.accessToken);
    await service.switchAccount(await owner.getAccount("fixture"));
    expect(disk().tokens?.access_token).toBe(active.accessToken);
    expect(writeAuth).toHaveBeenCalledTimes(2);
  });

  it("does not rewrite a historical workspace hint or auth.json when the quota request throws", async () => {
    const original = tokens("historical", false, "legacy");
    secrets.set("codex.account.fixture", JSON.stringify(original));
    mockPersistedAuth(original);
    const { owner, service, request } = commands();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await service.refreshQuota(await owner.getAccount("fixture"))).toBe(false);
    expect((await owner.getAccount("fixture"))?.quotaError?.code).toBe("QUOTA_FETCH_FAILED");
    expect(writeAuth).not.toHaveBeenCalled();
    expect(JSON.parse(secrets.get("codex.account.fixture")!)).toEqual(original);
  });

  it("publishes the import before quota completes, retains the last snapshot on failure and recovers", async () => {
    mockPersistedAuth(tokens("valid", false, "network"));
    const { owner, view, service, request } = commands();
    const pending = defer<Response>();
    request.mockReturnValueOnce(pending.promise);
    const importing = service.importCurrentAuth();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const published = view.refresh.mock.calls.length;
    pending.resolve(Response.json({ rate_limit: { primary_window: { used_percent: 50, limit_window_seconds: 18000 } } }));
    await importing;
    const saved = (await owner.listAccounts()).find((item) => item.isActive)!;
    expect(published).toBeGreaterThan(0);
    expect(saved.quotaSummary?.hourlyPercentage).toBe(50);
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await service.refreshQuota(saved)).toBe(false);
    const failed = await owner.getAccount(saved.id);
    expect(failed?.quotaError).toBeDefined();
    expect(failed?.quotaSummary).toEqual(saved.quotaSummary);
    expect(failed?.lastQuotaAt).toBe(saved.lastQuotaAt);
    expect(await service.refreshQuota(saved)).toBe(true);
    expect((await owner.getAccount(saved.id))?.quotaError).toBeUndefined();
    expect((await owner.getAccount(saved.id))?.quotaSummary?.hourlyPercentage).toBe(80);
  });
});

describe("token authority", () => {
  it("reports an empty quota refresh as failed and retains the last valid stored snapshot", async () => {
    secrets.set("codex.account.fixture", JSON.stringify(tokens("quota-validation")));
    const owner = repository();
    await owner.updateQuota("fixture", {
      hourlyPercentage: 70, hourlyWindowPresent: true, hourlyWindowMinutes: 300,
      weeklyPercentage: 85, weeklyWindowPresent: true, weeklyWindowMinutes: 10_080
    });
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(String(url)).toBe(QUOTA_USAGE_URL);
      return Response.json({ rate_limit: {} });
    });

    try {
      await expect(refreshSingleQuota(owner, { refresh: vi.fn() }, "fixture", {
        announce: false, warnQuota: false, forceRefresh: true
      })).resolves.toBe(false);
      const saved = await owner.getAccount("fixture");
      expect(saved?.quotaError?.message).toBe("Invalid quota response");
      expect(saved?.quotaSummary).toMatchObject({ hourlyPercentage: 70, weeklyPercentage: 85 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("persists quota history from a successful refresh and keeps it unchanged on invalid responses", async () => {
    const credential = tokens("quota-history");
    secrets.set("codex.account.fixture", JSON.stringify(credential));
    const owner = repository();
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    vi.spyOn(owner, "refreshResetCreditInventory").mockResolvedValue(undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(String(url)).toBe(QUOTA_USAGE_URL);
      return fetchMock.mock.calls.length === 1
        ? Response.json({ rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } } })
        : Response.json({ rate_limit: {} });
    });
    const refreshQuota = () => refreshSingleQuota(owner, { refresh: vi.fn() }, "fixture", {
      announce: false, warnQuota: false, forceRefresh: true
    });

    try {
      await expect(refreshQuota()).resolves.toBe(true);
      const first = (await repository().getAccount("fixture"))!;
      expect(readQuotaHistory(first, credential)).toEqual([{
        at: expect.any(Number), hourly: expect.objectContaining({ remaining: 0 }), weekly: undefined
      }]);
      expect((await owner.getAccount("backup"))?.quotaHistory).toBeUndefined();

      await expect(refreshQuota()).resolves.toBe(false);
      const latest = await repository().getAccount("fixture");
      expect(latest?.quotaError?.message).toBe("Invalid quota response");
      expect(latest?.quotaHistory).toEqual(first.quotaHistory);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("skips a valid quota response if another repository replaced its credentials before the write", async () => {
    const original = tokens("quota-before");
    const replacement = tokens("quota-after");
    secrets.set("codex.account.fixture", JSON.stringify(original));
    const owner = repository();
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    const request = defer<Response>();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => request.promise);
    const refreshing = refreshSingleQuota(owner, { refresh() {} }, "fixture", { announce: false, warnQuota: false, forceRefresh: true });
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await repository().updateTokens("fixture", replacement);
      request.resolve(Response.json({ rate_limit: { primary_window: { used_percent: 10 } } }));
      await expect(refreshing).resolves.toBe(false);
      const saved = await owner.getAccount("fixture");
      expect(saved?.quotaSummary).toBeUndefined();
      expect(saved?.quotaError).toBeUndefined();
      expect(await owner.getTokens("fixture", { syncExternal: false })).toEqual(replacement);
    } finally {
      request.resolve(Response.json({}));
      await refreshing.catch(() => undefined);
      fetchMock.mockRestore();
    }
  });

  it("reuses credentials saved by another window while the original quota request was awaiting its 401", async () => {
    const original = tokens("quota-original");
    const replacement = tokens("quota-replacement");
    secrets.set("codex.account.fixture", JSON.stringify(original));
    const owner = repository();
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    vi.spyOn(owner, "refreshResetCreditInventory").mockResolvedValue(undefined);
    const unauthorized = defer<Response>();
    const quotaTokens: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url) === RESET_CREDITS_URL) {
        return Response.json({ available_count: 0, credits: [] });
      }
      expect(String(url)).toBe(QUOTA_USAGE_URL);
      const headers = new Headers(init?.headers);
      expect(headers.get("ChatGPT-Account-Id")).toBe("acct-fixture");
      quotaTokens.push(headers.get("Authorization") ?? "");
      return quotaTokens.length === 1
        ? unauthorized.promise
        : Response.json({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 } } });
    });

    const result = refreshSingleQuota(owner, { refresh: vi.fn() }, "fixture", { announce: false, warnQuota: false });
    try {
      await vi.waitFor(() => expect(quotaTokens).toEqual([`Bearer ${original.accessToken}`]));
      await repository().updateTokens("fixture", replacement);
      unauthorized.resolve(Response.json({ detail: { code: "token_expired" } }, { status: 401 }));

      await expect(result).resolves.toBe(true);
      expect(quotaTokens).toEqual([`Bearer ${original.accessToken}`, `Bearer ${replacement.accessToken}`]);
      expect(refresh).not.toHaveBeenCalled();
      expect(await repository().getTokens("fixture", { syncExternal: false })).toEqual(replacement);
      expect((await owner.getAccount("fixture"))?.quotaSummary?.hourlyPercentage).toBe(70);
    } finally {
      unauthorized.resolve(new Response(null, { status: 401 }));
      await result.catch(() => undefined);
      fetchMock.mockRestore();
    }
  });

  it.each(["organization", "explicit accountId"])("rejects a conflicting OAuth renewal (%s) before it changes credentials", async (conflict) => {
    const withOrganization = (credential: CodexTokens, organizationId: string): CodexTokens => {
      const payload = Buffer.from(JSON.stringify({
        email: "fixture@example.test",
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture", organization_id: organizationId }
      })).toString("base64url");
      return { ...credential, accessToken: `header.${payload}.fixture` };
    };
    const original = withOrganization(tokens("scoped-original"), "org-original");
    const conflicting = conflict === "organization"
      ? withOrganization(tokens("scoped-conflict"), "org-other")
      : { ...withOrganization(tokens("scoped-conflict"), "org-original"), accountId: "acct-other" };
    secrets.set("codex.account.fixture", JSON.stringify(original));
    const persistedAuth = mockPersistedAuth(original);
    refresh.mockResolvedValueOnce(conflicting);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(String(url)).toBe(QUOTA_USAGE_URL);
      return Response.json({ detail: { code: "token_expired" } }, { status: 401 });
    });
    const owner = repository();

    try {
      await expect(refreshSingleQuota(owner, { refresh: vi.fn() }, "fixture", { announce: false, warnQuota: false }))
        .rejects.toThrow("workspace changed during token refresh");
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(secrets.get("codex.account.fixture")).toBe(JSON.stringify(original));
      expect(writeAuth).not.toHaveBeenCalled();
      expect(persistedAuth()).toEqual(authForTokens(original));
      const saved = await owner.getAccount("fixture");
      expect(saved?.accountId).toBe("acct-fixture");
      expect(saved?.quotaError).toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("keeps a repaired workspace as quota scope when OAuth does not replace a historical account ID hint", async () => {
    const original = tokens("legacy-original", false, "legacy");
    const renewed = { ...tokens("legacy-updated", false, "legacy"), accountId: undefined };
    secrets.set("codex.account.fixture", JSON.stringify(original));
    refresh.mockResolvedValueOnce(renewed);
    const persistedAuth = mockPersistedAuth(original);
    const owner = repository();
    vi.spyOn(owner, "refreshSubscriptionState").mockResolvedValue(undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(QUOTA_USAGE_URL);
      expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe("acct-fixture");
      return new Response(null, { status: 401 });
    });

    try {
      await expect(refreshSingleQuota(owner, { refresh: vi.fn() }, "fixture", { announce: false, warnQuota: false }))
        .resolves.toBe(false);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((await owner.getAccount("fixture"))?.accountId).toBe("acct-fixture");
      expect(JSON.parse(secrets.get("codex.account.fixture")!)).toEqual({ ...renewed, accountId: "acct-fixture" });
      expect(persistedAuth().tokens?.account_id).toBe("acct-fixture");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("keeps the new active account when deletion of the former account commits last", async () => {
    const entered = defer<void>();
    const resume = defer<void>();
    context.secrets.delete = async (key) => {
      entered.resolve();
      await resume.promise;
      secrets.delete(key);
    };
    secrets.set("codex.account.backup", JSON.stringify(tokens("backup", false, "backup")));
    const removing = repository().removeAccount("fixture");
    await entered.promise;
    try {
      await repository().switchAccount("backup");
      expect((await repository().getAccount("backup"))?.isActive).toBe(true);
    } finally {
      resume.resolve();
      await removing;
    }
    expect(await repository().getAccount("fixture")).toBeUndefined();
    expect(writeAuth.mock.calls.map(([value]) => value.accountId)).toEqual(["acct-backup"]);
    expect((await repository().getAccount("backup"))?.isActive).toBe(true);
  });

  it("keeps the reset-credit expiry when a concurrent quota result omitted it", async () => {
    const original = JSON.parse(secrets.get("codex.account.fixture")!) as CodexTokens;
    const owner = repository();
    await owner.updateQuota("fixture", {
      hourlyPercentage: 70,
      weeklyPercentage: 80,
      hourlyWindowPresent: true,
      hourlyWindowMinutes: 300,
      resetCreditsAvailable: 1
    });
    const { repo: quotaWindow, entered, resume } = pauseCredentialRead();
    const quota = quotaWindow.updateQuota(
      "fixture",
      {
        hourlyPercentage: 40,
        weeklyPercentage: 80,
        hourlyWindowPresent: true,
        hourlyWindowMinutes: 300,
        resetCreditsAvailable: 1
      },
      undefined,
      undefined,
      undefined,
      undefined,
      original
    );
    await entered;
    const expiry = Math.floor(Date.now() / 1000) + 600;
    try {
      await owner.updateResetCreditsSnapshot("fixture", 1, expiry);
      expect((await owner.getAccount("fixture"))?.quotaSummary?.resetCreditsNextExpiresAt).toBe(expiry);
    } finally {
      resume();
      await quota;
    }
    expect((await owner.getAccount("fixture"))?.quotaSummary).toMatchObject({
      hourlyPercentage: 40,
      resetCreditsNextExpiresAt: expiry
    });
  });

  it("mirrors current account tags when a refresh races with a user's edit", async () => {
    const { repo: quotaWindow, entered, resume } = pauseCredentialRead();
    const quota = quotaWindow.updateQuota("fixture", { hourlyPercentage: 40, weeklyPercentage: 80 });
    await entered;
    const mirrorPath = getAideckCodexAccountFilePath("fixture");
    try {
      await repository().setAccountTags("fixture", ["keep"]);
      expect(JSON.parse(await fs.readFile(mirrorPath, "utf8")).tags).toEqual(["keep"]);
    } finally {
      resume();
      await quota;
    }
    expect((await repository().getAccount("fixture"))?.tags).toEqual(["keep"]);
    expect(JSON.parse(await fs.readFile(mirrorPath, "utf8")).tags).toEqual(["keep"]);
  });

  it("keeps the edited AiDeck tags when an in-flight renewal publishes new credentials", async () => {
    const { repo, entered, resume } = pauseCredentialRead();
    const renewed = tokens("renewed");
    const renewal = repo.updateTokens("fixture", renewed);
    await entered;
    try {
      await repository().setAccountTags("fixture", ["keep"]);
    } finally {
      resume();
      await renewal;
    }
    const mirror = JSON.parse(await fs.readFile(getAideckCodexAccountFilePath("fixture"), "utf8"));
    expect(mirror.tags).toEqual(["keep"]);
    expect(mirror.tokens.refresh_token).toBe(renewed.refreshToken);
  });

  it("can initialize with a readable credential file in a read-only Codex home", async () => {
    const authDirectory = path.join(directory, "readonly-codex");
    await fs.mkdir(authDirectory);
    const current = tokens("original");
    const accountId = buildAccountStorageId("fixture@example.test", current.accountId, undefined);
    const saved = (await repository().getAccount("fixture"))!;
    await fs.writeFile(
      path.join(directory, "accounts-index.json"),
      JSON.stringify({
        accounts: [{ ...saved, id: accountId, isActive: false }]
      })
    );
    const auth = {
      OPENAI_API_KEY: null,
      tokens: {
        id_token: current.idToken,
        access_token: current.accessToken,
        refresh_token: current.refreshToken,
        account_id: current.accountId
      }
    };
    const file = path.join(authDirectory, "auth.json");
    await fs.writeFile(file, JSON.stringify(auth), { mode: 0o600 });
    authPath.mockReturnValue(file);
    readAuth.mockResolvedValue(auth);
    if (process.platform !== "win32") {
      await fs.chmod(authDirectory, 0o500);
    }
    try {
      const repo = repository();
      await repo.init();
      expect(await fs.readdir(authDirectory)).toEqual(["auth.json"]);
      expect((await repo.getAccount(accountId))?.isActive).toBe(true);
      expect(await repo.getTokens(accountId, { syncExternal: false })).toEqual(current);
      expect(await fs.readdir(path.join(directory, ".codex-accounts-manager"))).toContain("auth-locks");
      expect(writeAuth).not.toHaveBeenCalled();
    } finally {
      if (process.platform !== "win32") {
        await fs.chmod(authDirectory, 0o700);
      }
    }
  });

  it("does not overwrite the new active account when an old window finishes renewing the previous account", async () => {
    const pending = defer<CodexTokens>();
    refresh.mockReturnValue(pending.promise);
    secrets.set("codex.account.backup", JSON.stringify(tokens("backup", false, "backup")));
    const renewal = repository().getFreshTokens("fixture");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await repository().switchAccount("backup");
    const renewed = tokens("renewed");
    pending.resolve(renewed);
    expect(await renewal).toEqual(renewed);
    expect(writeAuth.mock.calls.map(([value]) => value.accountId)).toEqual(["acct-backup"]);
    expect((await repository().getAccount("backup"))?.isActive).toBe(true);
  });

  it("preserves independent account settings saved by two windows", async () => {
    const first = repository();
    const second = repository();
    await second.listAccounts();
    await first.setAccountTags("fixture", ["keep"]);
    first.dispose();
    await second.setStatusBarVisibility("backup", true);
    second.dispose();
    const records = await repository().listAccounts();
    expect(records.find((account) => account.id === "fixture")?.tags).toEqual(["keep"]);
    expect(records.find((account) => account.id === "backup")?.showInStatusBar).toBe(true);
  });

  it("keeps both edits when two windows add tags to the same account concurrently", async () => {
    await Promise.all([
      repository().addAccountTags(["fixture"], ["one"]),
      repository().addAccountTags(["fixture"], ["two"])
    ]);
    expect((await repository().getAccount("fixture"))?.tags).toEqual(expect.arrayContaining(["one", "two"]));
  });

  it("uses the current auth file even when a different VS Code profile still has the old account selected", async () => {
    const pending = defer<CodexTokens>();
    refresh.mockReturnValue(pending.promise);
    const renewal = repository().getFreshTokens("fixture");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const other = tokens("different-profile", false, "backup");
    readAuth.mockResolvedValue({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: other.idToken,
        access_token: other.accessToken,
        refresh_token: other.refreshToken,
        account_id: other.accountId
      }
    });
    pending.resolve(tokens("renewed"));

    await renewal;
    expect(writeAuth).not.toHaveBeenCalled();
  });

  it("does not rewrite active credentials during a quota refresh with unchanged tokens", async () => {
    const repo = repository();
    const original = await repo.getTokens("fixture");
    await repo.updateQuota("fixture", undefined, undefined, original, undefined, undefined, original);
    expect(writeAuth).not.toHaveBeenCalled();
  });

  it("rejects a stale token snapshot after newer credentials were saved", async () => {
    const repo = repository();
    const original = await repo.getTokens("fixture");
    const login = tokens("new-login");
    await repo.updateTokens("fixture", login);
    await repo.updateTokens("fixture", tokens("late-refresh"), original);
    expect(await repo.getTokens("fixture", { bypassCache: true, syncExternal: false })).toEqual(login);
  });
  it("rejects a stale quota result without rolling credentials back", async () => {
    const repo = repository();
    const original = await repo.getTokens("fixture");
    const login = tokens("new-login");
    await repo.updateTokens("fixture", login);
    await repo.updateQuota("fixture", undefined, undefined, tokens("late-refresh"), undefined, undefined, original);
    expect(await repo.getTokens("fixture", { bypassCache: true, syncExternal: false })).toEqual(login);
  });
  it("coalesces refreshes across independent repositories sharing storage", async () => {
    const renewed = tokens("renewed");
    refresh.mockResolvedValue(renewed);
    const results = await Promise.all(Array.from({ length: 4 }, () => repository().getFreshTokens("fixture")));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(results).toEqual([renewed, renewed, renewed, renewed]);
  });
  it("preserves a new login and its mirror when an old refresh completes later", async () => {
    const pending = defer<CodexTokens>();
    refresh.mockReturnValue(pending.promise);
    const owner = repository();
    const running = owner.getFreshTokens("fixture");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const login = tokens("new-login");
    await repository().updateTokens("fixture", login);
    pending.resolve(tokens("late-refresh"));
    expect(await running).toEqual(login);
    const mirror = JSON.parse(await fs.readFile(getAideckCodexAccountFilePath("fixture"), "utf8"));
    expect(mirror.tokens.refresh_token).toBe(login.refreshToken);
  });
  it("does not report an old refresh error against a newer valid login", async () => {
    const pending = defer<CodexTokens>();
    refresh.mockReturnValue(pending.promise);
    const running = repository().getFreshTokens("fixture");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const login = tokens("new-login");
    await repository().updateTokens("fixture", login);
    pending.reject(new Error("invalid_grant from the old request"));
    expect(await running).toEqual(login);
  });
  it("reuses a newer credential snapshot for concurrent stale 401 responses", async () => {
    const original = tokens("original");
    secrets.set("codex.account.fixture", JSON.stringify(original));
    const renewed = tokens("renewed");
    refresh.mockResolvedValue(renewed);
    const results = await Promise.all(
      [repository(), repository()].map((repo) =>
        repo.getFreshTokens("fixture", { force: true, expectedTokens: original })
      )
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(results).toEqual([renewed, renewed]);
  });
  it("does not restore deleted credentials when a refresh completes", async () => {
    const pending = defer<CodexTokens>();
    refresh.mockReturnValue(pending.promise);
    const running = repository().getFreshTokens("fixture");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await repository().removeAccount("fixture");
    pending.resolve(tokens("late-refresh"));
    await running.catch(() => undefined);
    expect(secrets.has("codex.account.fixture")).toBe(false);
  });

  it("does not recreate auth.json when the user signs out during renewal", async () => {
    const original = tokens("disk-current", true);
    const active = await seedAccountForTokens(original);
    const authFile = path.join(directory, "auth.json");
    await fs.writeFile(authFile, JSON.stringify(authForTokens(original)), { mode: 0o600 });
    readAuth.mockResolvedValue(authForTokens(original));
    writeAuth.mockImplementation(async (credentials: CodexTokens) => {
      await fs.writeFile(authFile, JSON.stringify(authForTokens(credentials)), { mode: 0o600 });
    });
    const pending = defer<CodexTokens>();
    const renewed = tokens("renewed");
    refresh.mockReturnValue(pending.promise);
    const renewing = repository().getFreshTokens(active.id);

    try {
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith(original.refreshToken, original.idToken));
      await fs.rm(authFile);
      readAuth.mockResolvedValue(undefined);
      expect(await repository().getAccount(active.id)).toMatchObject({ isActive: true });
    } finally {
      pending.resolve(renewed);
      await renewing;
    }

    expect(await renewing).toEqual(renewed);
    expect(await repository().getTokens(active.id, { syncExternal: false })).toEqual(renewed);
    expect(writeAuth).not.toHaveBeenCalled();
    await expect(fs.stat(authFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not re-import a deleted account from an earlier startup mirror snapshot", async () => {
    const credentials = tokens("mirror");
    const active = await seedAccountForTokens(credentials);
    await mirrorAideckCodexAccount(active, credentials);
    const mirrorFile = getAideckCodexAccountFilePath(active.id);
    const captured = defer<number>();
    const resume = defer<void>();
    afterMirrorSnapshot.mockImplementationOnce(async (entryCount) => {
      captured.resolve(entryCount);
      await resume.promise;
    });
    const initializing = repository().init();
    try {
      const entryCount = await Promise.race([captured.promise, initializing.then(() => 0)]);
      expect(entryCount).toBe(1);
      await repository().removeAccount(active.id);
      expect(await repository().getAccount(active.id)).toBeUndefined();
      await expect(fs.stat(mirrorFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      resume.resolve();
      await initializing;
    }

    expect(await repository().getAccount(active.id)).toBeUndefined();
    expect(secrets.has(`codex.account.${active.id}`)).toBe(false);
    await expect(fs.stat(mirrorFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not restore credentials from an AiDeck mirror read during account deletion", async () => {
    const active = (await repository().getAccount("fixture"))!;
    await mirrorAideckCodexAccount(active, tokens("mirror"));
    const { repo: owner, deleted, resume } = pauseAfterSecretDeletion();
    const removing = owner.removeAccount(active.id);
    await deleted;
    const refreshing = repository().getFreshTokens(active.id);
    try {
      await vi.waitFor(() => {
        expect(lockRequested.mock.calls.filter(([key]) => key === `write:${active.id}`)).toHaveLength(2);
      });
    } finally {
      resume();
      await removing;
    }

    expect(await refreshing).toBeUndefined();
    expect(await repository().getAccount(active.id)).toBeUndefined();
    expect(secrets.has(`codex.account.${active.id}`)).toBe(false);
  });

  it("does not hydrate auth credentials from a watcher that overlaps account deletion", async () => {
    const credentials = tokens("disk");
    const active = await seedAccountForTokens(credentials);
    readAuth.mockResolvedValue(authForTokens(credentials));
    const { repo: owner, deleted, resume } = pauseAfterSecretDeletion();
    const removing = owner.removeAccount(active.id);
    await deleted;
    const syncing = repository().syncActiveAccountFromAuthFile();
    try {
      await vi.waitFor(() => {
        expect(lockRequested.mock.calls.filter(([key]) => key === `write:${active.id}`)).toHaveLength(2);
      });
    } finally {
      resume();
      await removing;
    }

    await syncing;
    expect(await repository().getAccount(active.id)).toBeUndefined();
    expect(secrets.has(`codex.account.${active.id}`)).toBe(false);
  });

  it("recreates a deleted account when an explicit import acquires its write lock after deletion", async () => {
    const active = await seedAccountForTokens(tokens("original"));
    const { repo: owner, deleted, resume } = pauseAfterSecretDeletion();
    const removing = owner.removeAccount(active.id);
    await deleted;
    const importedCredentials = tokens("explicit-import");
    const importing = repository().upsertFromTokens(importedCredentials);
    try {
      await vi.waitFor(() => {
        expect(lockRequested.mock.calls.filter(([key]) => key === `write:${active.id}`)).toHaveLength(2);
      });
    } finally {
      resume();
      await removing;
    }

    const imported = await importing;
    expect(imported.id).toBe(active.id);
    const reopened = repository();
    expect(await reopened.getAccount(active.id)).toMatchObject({
      id: active.id,
      email: active.email,
      isActive: false
    });
    expect(await reopened.getTokens(active.id, { syncExternal: false })).toEqual(importedCredentials);
  });

  it("keeps renewed AiDeck credentials when another window later synchronizes active auth", async () => {
    const older = tokens("disk-old", true);
    const active = await seedAccountForTokens(older);
    const readDisk = mockPersistedAuth(older);
    const mirror = tokens("aideck-newer");
    await mirrorAideckCodexAccount(active, mirror);
    const renewed = tokens("renewed");
    refresh.mockResolvedValue(renewed);

    expect(await repository().getFreshTokens(active.id, { force: true })).toEqual(renewed);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(mirror.refreshToken, mirror.idToken);
    const watcher = repository();
    await watcher.syncActiveAccountFromAuthFile();

    expect(await watcher.getTokens(active.id, { bypassCache: true, syncExternal: false })).toEqual(renewed);
    expect(readDisk().tokens?.refresh_token).toBe(renewed.refreshToken);
  });

  it("preserves already-adopted credentials during sync and renews an older auth file", async () => {
    const now = Math.floor(Date.now() / 1000);
    const older = tokens("disk-old", false, "fixture", now - 60);
    const adopted = tokens("aideck-adopted", false, "fixture", now - 30);
    const active = await seedAccountForTokens(adopted);
    const readDisk = mockPersistedAuth(older);
    await mirrorAideckCodexAccount(active, adopted);
    const watcher = repository();
    await watcher.syncActiveAccountFromAuthFile();
    expect(await watcher.getTokens(active.id, { bypassCache: true, syncExternal: false })).toEqual(adopted);
    expect(writeAuth).not.toHaveBeenCalled();

    const renewed = tokens("renewed", false, "fixture", now);
    refresh.mockResolvedValue(renewed);

    expect(await repository().getFreshTokens(active.id, { force: true })).toEqual(renewed);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(adopted.refreshToken, adopted.idToken);
    expect(writeAuth).toHaveBeenCalledExactlyOnceWith(renewed);
    expect(readDisk().tokens?.refresh_token).toBe(renewed.refreshToken);
  });
});
