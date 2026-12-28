import * as vscode from "vscode";
import { AccountError, createError, ErrorCode, NetworkError } from "../../core";
import { CodexAccountRecord, CodexTokens } from "../../core/types";
import {
  getCodexAccountsConfiguration,
  normalizeAutoSwitchThreshold,
  normalizeQuotaWarningThreshold
} from "../../infrastructure/config/extensionSettings";
import { QuotaRefreshResult, refreshQuota } from "../../services";
import { AccountsRepository } from "../../storage";
import { sameAccountWorkspace } from "../../storage/accountMetadata";
import { needsWindowReloadForAccount } from "../../presentation/workbench/windowRuntimeAccount";
import {
  clearAutoSwitchLock,
  isAutoSwitchLocked,
  recordAutoSwitchReason
} from "../../presentation/workbench/autoSwitchState";
import { clearTokenAutomationError } from "../../presentation/workbench/tokenAutomationState";
import { getCommandCopy, getLanguage, getQuotaWarningCopy, resolveLongQuotaLabel } from "../../utils";
import { extractClaims } from "../../utils/jwt";
import { getDashboardCopy } from "../dashboard/copy";
import { autoReloadWindowForAccount, handleCodexAppRestartPreference } from "./switchEffects";
import { refreshResetCreditInventory } from "./resetCreditInventory";

const AUTO_SWITCH_ENABLED = "autoSwitchEnabled";
const HOURLY_QUOTA_CONTROL_ENABLED = "hourlyQuotaControlEnabled";
const AUTO_SWITCH_RELOAD_WINDOW_ENABLED = "autoSwitchReloadWindowEnabled";
const AUTO_SWITCH_HOURLY_THRESHOLD = "autoSwitchHourlyThreshold";
const AUTO_SWITCH_WEEKLY_THRESHOLD = "autoSwitchWeeklyThreshold";
const QUOTA_WARNING_ENABLED = "quotaWarningEnabled";
const QUOTA_WARNING_THRESHOLD = "quotaWarningThreshold";
const MAX_WARNINGS_PER_CYCLE = 3;
const quotaWarningCounts = new Map<string, number>();

export type RefreshView = {
  refresh(): void;
  markObservedAuthIdentity?: (accountId?: string) => void;
};

type RefreshSingleQuotaOptions = {
  announce?: boolean;
  awaitSubscriptionRefresh?: boolean;
  forceRefresh?: boolean;
  refreshView?: boolean;
  throwOnFailure?: boolean;
  warnQuota?: boolean;
};

/** Refresh and store quota without triggering any account switching or UI effects. */
export async function refreshStoredAccountQuota(
  repo: AccountsRepository,
  account: CodexAccountRecord,
  tokens: CodexTokens,
  forceRefresh: boolean,
  signal?: AbortSignal
): Promise<{ result: QuotaRefreshResult; updatedAccount: CodexAccountRecord; requestTokens: CodexTokens }> {
  let requestTokens = tokens;
  let result: QuotaRefreshResult;
  try {
    result = await refreshQuota(account, requestTokens, forceRefresh);
  } catch (error) {
    result = {
      error: {
        code: ErrorCode.QUOTA_FETCH_FAILED,
        message: error instanceof NetworkError && error.code === ErrorCode.NETWORK_ERROR
          ? error.message : "Codex quota request failed",
        timestamp: Math.floor(Date.now() / 1000)
      }
    };
  }
  if (result.error?.statusCode === 401 && tokens.refreshToken && !signal?.aborted) {
    await verifyQuotaWorkspace(repo, account);
    const refreshed = await repo.getFreshTokens(account.id, {
      force: true,
      expectedTokens: tokens,
      validateRefreshedTokens: (replacement, previous) => verifyQuotaRetryTokens(account, tokens, replacement, previous)
    }).catch((error: unknown) => {
      if (error instanceof AccountError && error.code === ErrorCode.ACCOUNT_INVALID_DATA) {
        throw error;
      }
      return undefined;
    });
    await verifyQuotaWorkspace(repo, account);
    if (!refreshed?.accessToken) {
      result = { error: { ...result.error, message: `${result.error.message} (token refresh failed)` } };
    } else if (!signal?.aborted) {
      verifyQuotaRetryTokens(account, tokens, refreshed);
      requestTokens = refreshed;
      try {
        result = await refreshQuota(account, requestTokens, true);
      } catch {
        result = {
          error: { message: "Codex quota retry failed after token refresh", timestamp: Math.floor(Date.now() / 1000) }
        };
      }
    }
  }

  return storeQuotaResult(repo, account, requestTokens, result);
}

async function storeQuotaResult(
  repo: AccountsRepository,
  account: CodexAccountRecord,
  requestTokens: CodexTokens,
  result: QuotaRefreshResult
) {
  let superseded = false;
  const updatedAccount = await repo.updateQuota(
    account.id,
    result.quota,
    result.error,
    result.error ? undefined : result.updatedTokens,
    result.updatedPlanType,
    result.updatedSubscriptionActiveUntil,
    requestTokens,
    account,
    result.observedAt,
    () => { superseded = true; }
  );
  if (superseded) {
    result = { error: { code: "quota_refresh_superseded", message: "Codex quota refresh was superseded by a newer update", timestamp: Math.floor(Date.now() / 1000) } };
  } else if (result.error?.code === "workspace_identity_mismatch") {
    result = { ...result, error: { ...result.error, message: getDashboardCopy(getLanguage()).quotaWorkspaceMismatch } };
  }
  return { result, updatedAccount, requestTokens };
}

async function refreshAccountQuota(
  repo: AccountsRepository,
  account: CodexAccountRecord,
  forceRefresh: boolean,
  awaitSubscriptionRefresh = false
) {
  let failedTokens: CodexTokens | undefined;
  let tokens: CodexTokens | undefined;
  try {
    tokens = await repo.getFreshTokens(account.id, {
      onRenewalFailure: (snapshot) => { failedTokens = snapshot; }
    });
  } catch (error) {
    if (!failedTokens) {
      throw error;
    }
    // Never publish an OAuth response body or attribute a failed renewal to a newer login.
    return storeQuotaResult(repo, account, failedTokens, {
      error: {
        code: ErrorCode.AUTH_REFRESH_FAILED,
        message: "Codex token refresh failed",
        timestamp: Math.floor(Date.now() / 1000)
      }
    });
  }
  if (!tokens) {
    throw createError.accountNotFound(account.email);
  }
  const stored = await refreshStoredAccountQuota(repo, account, tokens, forceRefresh);
  if (stored.result.error?.code !== ErrorCode.QUOTA_FETCH_FAILED) {
    // 普通刷新在后台更新订阅，只有账号信息同步需要等订阅写入后再发布页面状态。
    const subscription = repo.refreshSubscriptionState(account.id, forceRefresh).catch(() => undefined);
    if (awaitSubscriptionRefresh) {
      await subscription;
    }
  }
  return stored;
}

function verifyQuotaRetryTokens(
  account: CodexAccountRecord,
  previous: CodexTokens,
  current: CodexTokens,
  storedBeforeRenewal?: CodexTokens
): void {
  const oldWorkspace = getQuotaTokenWorkspace(previous);
  const newWorkspace = getQuotaTokenWorkspace(current);
  // An unchanged token hint is replaced by the saved workspace in updateTokens.
  const changesSavedScope = storedBeforeRenewal && current.accountId !== storedBeforeRenewal.accountId &&
    hasKnownIdentityConflict(account.accountId, current.accountId);
  if (
    changesSavedScope ||
    (!account.accountId && hasKnownIdentityConflict(oldWorkspace.accountId, newWorkspace.accountId)) ||
    hasKnownIdentityConflict(oldWorkspace.organizationId, newWorkspace.organizationId) ||
    hasKnownIdentityConflict(oldWorkspace.userId, newWorkspace.userId)
  ) {
    throw new AccountError("Codex workspace changed during token refresh", { code: ErrorCode.ACCOUNT_INVALID_DATA });
  }
}

function getQuotaTokenWorkspace(tokens: CodexTokens) {
  const access = readTokenClaims(tokens.accessToken);
  const identity = readTokenClaims(tokens.idToken);
  return {
    accountId: tokens.accountId ?? identity?.accountId ?? access?.accountId,
    organizationId: access?.organizationId ?? identity?.organizationId,
    userId: access?.userId ?? identity?.userId
  };
}

function readTokenClaims(token: string): ReturnType<typeof extractClaims> | undefined {
  try {
    return extractClaims(token, token);
  } catch {
    return undefined;
  }
}

function hasKnownIdentityConflict(previous: string | undefined, current: string | undefined): boolean {
  return Boolean(previous && current && previous !== current);
}

async function verifyQuotaWorkspace(repo: AccountsRepository, account: CodexAccountRecord): Promise<void> {
  const current = await repo.getAccount(account.id);
  if (!current) {
    throw createError.accountNotFound(account.id);
  }
  if (!sameAccountWorkspace(current, account)) {
    throw new AccountError("Codex workspace changed during quota refresh", { code: ErrorCode.ACCOUNT_INVALID_DATA });
  }
}

export async function refreshSingleQuota(
  repo: AccountsRepository,
  view: RefreshView,
  accountId: string,
  options: RefreshSingleQuotaOptions = {}
): Promise<boolean> {
  const announce = options.announce ?? true;
  const forceRefresh = options.forceRefresh ?? announce;
  const awaitSubscriptionRefresh = options.awaitSubscriptionRefresh ?? false;
  const shouldRefreshView = options.refreshView ?? true;
  const warnQuota = options.warnQuota ?? true;
  const account = await repo.getAccount(accountId);
  if (!account) {
    if (options.throwOnFailure) {
      throw createError.accountNotFound(accountId);
    }
    return false;
  }

  const { result, updatedAccount, requestTokens } = await refreshAccountQuota(repo, account, forceRefresh, awaitSubscriptionRefresh);
  // 后台异步拉取重置次数明细（含最新可用次数与最近到期时间），不阻塞配额刷新
  if (!result.error && updatedAccount.quotaSummary) {
    void syncResetCreditsSnapshot(repo, view, updatedAccount, result.updatedTokens ?? requestTokens);
  }
  if (!result.error) {
    clearTokenAutomationError(accountId);
  }
  if (shouldRefreshView) {
    view.refresh();
  }
  const switched = warnQuota && !result.error && account.isActive ? await maybeAutoSwitchForActiveQuota(repo, view) : false;
  if (warnQuota && !result.error && !switched) {
    await maybeWarnForAccount(repo, accountId);
  }

  const replacedBySuccess = result.error?.code === "quota_refresh_superseded" && !updatedAccount.quotaError &&
    (updatedAccount.lastQuotaAt ?? 0) > (account.lastQuotaAt ?? 0);
  if (announce && !switched && !replacedBySuccess) {
    const copy = getCommandCopy();
    const label = formatAccountToastLabel(account);
    if (result.error) {
      void vscode.window.showWarningMessage(copy.failedToRefresh(label, result.error.message));
    } else {
      void vscode.window.showInformationMessage(copy.quotaRefreshed(label));
    }
  }
  if (options.throwOnFailure && result.error) {
    throw new Error(result.error.message, { cause: result.error });
  }
  return !result.error;
}

export async function refreshImportedAccountQuota(
  repo: AccountsRepository,
  accountId: string
): Promise<QuotaRefreshResult> {
  const account = await repo.getAccount(accountId);
  if (!account) {
    throw createError.accountNotFound(accountId);
  }

  const { result, updatedAccount, requestTokens } = await refreshAccountQuota(repo, account, true);
  if (!result.error && updatedAccount.quotaSummary) {
    void syncResetCreditsSnapshot(repo, undefined, updatedAccount, result.updatedTokens ?? requestTokens);
  }
  if (!result.error) {
    clearTokenAutomationError(accountId);
    await maybeWarnForAccount(repo, accountId);
  }
  return result;
}

async function syncResetCreditsSnapshot(
  repo: AccountsRepository,
  view: RefreshView | undefined,
  updatedAccount: CodexAccountRecord,
  tokens: CodexTokens
): Promise<void> {
  try {
    if (await refreshResetCreditInventory(repo, updatedAccount, { tokens })) {
      view?.refresh();
    }
  } catch {
    return;
  }
}

export async function refreshSingleQuotaSafely(
  repo: AccountsRepository,
  view: RefreshView,
  accountId: string,
  options: { forceRefresh?: boolean } = {}
): Promise<boolean> {
  try {
    return await refreshSingleQuota(repo, view, accountId, {
      announce: false,
      forceRefresh: options.forceRefresh ?? false,
      refreshView: false,
      warnQuota: false
    });
  } catch (error) {
    const account = await repo.getAccount(accountId);
    const label = account ? formatAccountToastLabel(account) : accountId;
    console.warn(`[codexAccounts] auto refresh failed for ${label}:`, error);
    return false;
  }
}

export async function maybeWarnForActiveQuota(repo: AccountsRepository, refreshed?: ReadonlySet<string>): Promise<void> {
  const accounts = await repo.listAccounts();
  const active = accounts.find((account) => account.isActive);
  if (!active || (refreshed && !refreshed.has(active.id))) {
    return;
  }
  await maybeWarnForAccount(repo, active.id);
}

export async function maybeAutoSwitchForActiveQuota(
  repo: AccountsRepository, view: RefreshView, refreshed?: ReadonlySet<string>, skipped?: ReadonlySet<string>
): Promise<boolean> {
  const config = getCodexAccountsConfiguration();
  if (!config.get<boolean>(AUTO_SWITCH_ENABLED, false)) {
    return false;
  }

  const hourlyThreshold = normalizeAutoSwitchThreshold(config.get<number>(AUTO_SWITCH_HOURLY_THRESHOLD, 20));
  const weeklyThreshold = normalizeAutoSwitchThreshold(config.get<number>(AUTO_SWITCH_WEEKLY_THRESHOLD, 20));
  const hourlyQuotaControlEnabled = config.get<boolean>(HOURLY_QUOTA_CONTROL_ENABLED, false);
  const accounts = await repo.listAccounts();
  const active = accounts.find((account) => account.isActive);
  if (!active?.quotaSummary || active.quotaError || (refreshed && !refreshed.has(active.id))) {
    return false;
  }
  if (isAutoSwitchLocked(active.id)) {
    return false;
  }

  const activeHourlyTriggered =
    hourlyQuotaControlEnabled &&
    hasComparableHourlyWindow(active) &&
    active.quotaSummary.hourlyPercentage <= hourlyThreshold;
  const activeWeeklyTriggered =
    hasComparableWeeklyWindow(active) && active.quotaSummary.weeklyPercentage <= weeklyThreshold;
  const shouldSwitch = activeHourlyTriggered || activeWeeklyTriggered;
  if (!shouldSwitch) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);
  const candidates = accounts
    .filter(
      (account) =>
        !account.isActive &&
        (!refreshed || refreshed.has(account.id) || skipped?.has(account.id)) &&
        !!account.quotaSummary &&
        !account.quotaError &&
        !hasExhaustedQuotaWindow(account, now) &&
        (!activeHourlyTriggered ||
          (hasComparableHourlyWindow(account) && account.quotaSummary.hourlyPercentage > hourlyThreshold)) &&
        (!activeWeeklyTriggered ||
          (hasComparableWeeklyWindow(account) && account.quotaSummary.weeklyPercentage > weeklyThreshold))
    )
    .sort(compareAutoSwitchCandidate(hourlyThreshold, weeklyThreshold, activeHourlyTriggered, activeWeeklyTriggered));

  const next = candidates[0];
  if (!next) {
    return false;
  }

  const matchedRules = buildMatchedRules();
  await repo.switchAccount(next.id);
  clearAutoSwitchLock(active.id);
  recordAutoSwitchReason({
    fromAccountId: active.id,
    fromEmail: active.email,
    toAccountId: next.id,
    toEmail: next.email,
    trigger: activeHourlyTriggered && activeWeeklyTriggered ? "hourly_and_weekly" : activeHourlyTriggered ? "hourly" : "weekly",
    matchedRules,
    hourlyThreshold,
    weeklyThreshold,
    createdAt: Date.now()
  });
  view.markObservedAuthIdentity?.(next.id);
  view.refresh();

  if (!needsWindowReloadForAccount(next.id)) {
    return true;
  }

  if (config.get<boolean>(AUTO_SWITCH_RELOAD_WINDOW_ENABLED, false)) {
    await handleCodexAppRestartPreference({ allowManualPrompt: false });
    await autoReloadWindowForAccount(next.id);
    return true;
  }

  const copy = getDashboardCopy(getLanguage());
  const commandCopy = getCommandCopy();
  const choice = await vscode.window.showInformationMessage(
    `${copy.autoSwitchToastSwitched.replace("{account}", formatAccountToastLabel(next))} (${formatAutoSwitchReasonText(
      matchedRules,
      copy
    )}) ${commandCopy.switchedAndAskReload(next.email)}`,
    commandCopy.reloadNow,
    commandCopy.later
  );
  if (choice === commandCopy.reloadNow) {
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
  return true;
}

function hasExhaustedQuotaWindow(account: CodexAccountRecord, now: number): boolean {
  const quota = account.quotaSummary;
  return Boolean(quota && (
    (quota.hourlyWindowPresent === true && quota.hourlyPercentage === 0 && (quota.hourlyResetTime ?? Infinity) > now) ||
    (quota.weeklyWindowPresent === true && quota.weeklyPercentage === 0 && (quota.weeklyResetTime ?? Infinity) > now)
  ));
}

export async function maybeWarnForAccount(repo: AccountsRepository, accountId: string): Promise<void> {
  const config = getCodexAccountsConfiguration();
  if (!config.get<boolean>(QUOTA_WARNING_ENABLED, false)) {
    quotaWarningCounts.clear();
    return;
  }

  const threshold = normalizeQuotaWarningThreshold(config.get<number>(QUOTA_WARNING_THRESHOLD, 20));
  const hourlyQuotaControlEnabled = config.get<boolean>(HOURLY_QUOTA_CONTROL_ENABLED, false);
  const account = await repo.getAccount(accountId);
  if (!account?.isActive || !account.quotaSummary) {
    return;
  }

  const copy = getQuotaWarningCopy();
  if (!hourlyQuotaControlEnabled) {
    clearQuotaWarningCountsForDimension("hourly");
  }

  const checks: Array<{ dimension: "hourly" | "weekly"; label: string; value: number }> = [];
  if (hourlyQuotaControlEnabled && hasComparableHourlyWindow(account)) {
    checks.push({ dimension: "hourly", label: copy.hourlyLabel, value: account.quotaSummary.hourlyPercentage });
  } else {
    clearQuotaWarningCount(account.id, "hourly");
  }
  if (hasComparableWeeklyWindow(account)) {
    checks.push({
      dimension: "weekly",
      label: resolveLongQuotaLabel(
        account.planType,
        account.quotaSummary.weeklyWindowMinutes,
        getLanguage(),
        copy.weeklyLabel
      ),
      value: account.quotaSummary.weeklyPercentage
    });
  } else {
    clearQuotaWarningCount(account.id, "weekly");
  }

  for (const check of checks) {
    const warnKey = `${account.id}:${check.dimension}:${threshold}`;
    if (typeof check.value !== "number" || check.value > threshold) {
      quotaWarningCounts.delete(warnKey);
      continue;
    }

    const warningCount = quotaWarningCounts.get(warnKey) ?? 0;
    if (warningCount >= MAX_WARNINGS_PER_CYCLE) {
      continue;
    }

    quotaWarningCounts.set(warnKey, warningCount + 1);
    void vscode.window
      .showWarningMessage(
        copy.message(formatAccountToastLabel(account), check.label, check.value, threshold),
        copy.dismiss,
        copy.switchNow
      )
      .then((selection) => {
        if (selection === copy.switchNow) {
          void vscode.commands.executeCommand("codexAccounts.switchAccount");
        }
      });
  }
}

function clearQuotaWarningCountsForDimension(dimension: "hourly" | "weekly"): void {
  for (const key of quotaWarningCounts.keys()) {
    if (key.includes(`:${dimension}:`)) {
      quotaWarningCounts.delete(key);
    }
  }
}

function clearQuotaWarningCount(accountId: string, dimension: "hourly" | "weekly"): void {
  const prefix = `${accountId}:${dimension}:`;
  for (const key of quotaWarningCounts.keys()) {
    if (key.startsWith(prefix)) {
      quotaWarningCounts.delete(key);
    }
  }
}

export function formatAccountToastLabel(account: CodexAccountRecord): string {
  const team = account.accountName?.trim();
  if (team) {
    return `${team} · ${account.email}`;
  }
  return account.email;
}

function compareAutoSwitchCandidate(
  hourlyThreshold: number,
  weeklyThreshold: number,
  activeHourlyTriggered: boolean,
  activeWeeklyTriggered: boolean
) {
  return (left: CodexAccountRecord, right: CodexAccountRecord): number => {
    const leftScore = getAutoSwitchScore(left, hourlyThreshold, weeklyThreshold, activeHourlyTriggered, activeWeeklyTriggered);
    const rightScore = getAutoSwitchScore(right, hourlyThreshold, weeklyThreshold, activeHourlyTriggered, activeWeeklyTriggered);
    return rightScore - leftScore;
  };
}

function getAutoSwitchScore(
  account: CodexAccountRecord,
  hourlyThreshold: number,
  weeklyThreshold: number,
  activeHourlyTriggered: boolean,
  activeWeeklyTriggered: boolean
): number {
  const quota = account.quotaSummary;
  if (!quota) {
    return Number.NEGATIVE_INFINITY;
  }

  const margins: number[] = [];
  if (activeHourlyTriggered && hasComparableHourlyWindow(account)) {
    margins.push(quota.hourlyPercentage - hourlyThreshold);
  }
  if (activeWeeklyTriggered && hasComparableWeeklyWindow(account)) {
    margins.push(quota.weeklyPercentage - weeklyThreshold);
  }
  if (!margins.length) {
    return Number.NEGATIVE_INFINITY;
  }

  const safetyFloor = Math.min(...margins);
  const quotaTotal = margins.reduce((sum, margin) => sum + margin, 0);
  const freshness = account.lastQuotaAt ?? 0;

  return safetyFloor * 1_000_000 + quotaTotal * 1000 + freshness / 1_000_000_000_000;
}

function hasComparableHourlyWindow(account: CodexAccountRecord): boolean {
  const quota = account.quotaSummary;
  if (!quota?.hourlyWindowPresent) {
    return false;
  }

  const windowMinutes = quota.hourlyWindowMinutes;
  return (
    typeof quota.hourlyPercentage === "number" &&
    Number.isFinite(quota.hourlyPercentage) &&
    typeof windowMinutes === "number" &&
    windowMinutes > 0 &&
    windowMinutes <= 360
  );
}

function hasComparableWeeklyWindow(account: CodexAccountRecord): boolean {
  const quota = account.quotaSummary;
  if (!quota?.weeklyWindowPresent) {
    return false;
  }

  const windowMinutes = quota.weeklyWindowMinutes;
  return (
    typeof quota.weeklyPercentage === "number" &&
    Number.isFinite(quota.weeklyPercentage) &&
    typeof windowMinutes === "number" &&
    windowMinutes >= 1440
  );
}

function buildMatchedRules(): string[] {
  return ["quota"];
}

function formatAutoSwitchReasonText(matchedRules: string[], copy: ReturnType<typeof getDashboardCopy>): string {
  const labels = matchedRules.map(() => copy.autoSwitchRuleQuota);
  return labels.join(" · ");
}
