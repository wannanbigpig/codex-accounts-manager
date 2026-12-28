import * as path from "path";
import * as vscode from "vscode";
import { loginWithOAuth } from "../../auth";
import { checkOAuthCancellation } from "../../auth/oauth";
import { getCodexHome } from "../../codex";
import { getErrorMessage } from "../../core";
import { CodexAccountRecord } from "../../core/types";
import { AccountsRepository } from "../../storage";
import { readCurrentAuthAccountStorageId } from "../../utils/accountIdentity";
import { runWithConcurrencyLimit } from "../../utils/concurrency";
import { getCurrentWindowRuntimeAccountId, needsWindowReloadForAccount } from "../../presentation/workbench/windowRuntimeAccount";
import { AUTO_REFRESH_PLANS } from "../../domain/dashboard/types";
import { resolveAccountPlanCategory } from "../dashboard/copy";
import { getCommandCopy, getLanguage, logNetworkEvent, resolveLongQuotaLabel, t } from "../../utils";
import { openDetailsPanel } from "../../ui";
import { openQuotaSummaryPanel } from "../../ui/quotaSummary";
import {
  RefreshView,
  formatAccountToastLabel,
  maybeAutoSwitchForActiveQuota,
  maybeWarnForActiveQuota,
  refreshImportedAccountQuota,
  refreshSingleQuota,
  refreshSingleQuotaSafely
} from "./quota";
import { handleCodexAppRestartPreference, promptWindowReloadForAccount } from "./switchEffects";
const REFRESH_ALL_SILENT_CONCURRENCY = 1;
const REFRESH_ALL_MANUAL_CONCURRENCY = 2;
const REFRESH_ALL_SILENT_DELAY_MS = 300;
const REFRESH_ALL_MANUAL_DELAY_MS = 150;

type ImportNotifications = {
  success: (email: string) => string;
  partial: (email: string, message: string) => string;
};

export async function importCurrentAccount(repo: AccountsRepository, view: RefreshView, copy: ImportNotifications): Promise<void> {
  const account = await repo.importCurrentAuth();
  view.markObservedAuthIdentity?.(account.id);
  view.refresh();
  // Only bound the foreground wait. The original quota request still owns the guarded write and final notification.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      finishCurrentImport(repo, view, account, copy),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          void vscode.window.showInformationMessage(t()("message.importedQuotaPending", { email: account.email }));
          resolve();
        }, 15_000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function finishCurrentImport(
  repo: AccountsRepository, view: RefreshView, account: CodexAccountRecord, copy: ImportNotifications
): Promise<void> {
  let quotaError: string | undefined;
  try {
    const result = await refreshImportedAccountQuota(repo, account.id);
    quotaError = result.error?.message;
  } catch (error) {
    // The import is already committed even if the account changes or quota persistence fails.
    console.warn("[codexAccounts] post-import quota refresh failed", error instanceof Error ? error.name : "unknown");
    quotaError = "Codex quota refresh failed";
  } finally {
    view.refresh();
  }
  if (quotaError) {
    void vscode.window.showWarningMessage(copy.partial(account.email, quotaError));
  } else {
    void vscode.window.showInformationMessage(copy.success(account.email));
  }
  if (!needsWindowReloadForAccount(account.id)) {
    return;
  }
  // A switch can finish in another window before the import's network calls return.
  const accounts = await repo.listAccounts().catch(() => []);
  const stillActive = accounts.some((item) => item.isActive && item.id === account.id) &&
    await readCurrentAuthAccountStorageId(accounts).catch(() => undefined) === account.id;
  if (stillActive) {
    void promptWindowReloadForAccount(account).catch(() => {
      console.warn("[codexAccounts] post-import reload prompt failed");
    });
  }
}

export class AccountsCommandService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly repo: AccountsRepository,
    private readonly view: RefreshView
  ) {}

  async addAccount(): Promise<void> {
    const copy = getCommandCopy();
    try {
      logNetworkEvent("account.add", { step: "started" });
      await this.withProgress(
        copy.progressAddAccount,
        async (_progress, cancellationToken) => {
          const tokens = await loginWithOAuth(cancellationToken);
          logNetworkEvent("account.add", {
            step: "oauth-complete",
            hasRefreshToken: Boolean(tokens.refreshToken),
            accountId: tokens.accountId
          });
          const account = await this.repo.upsertFromTokens(tokens, false, () => checkOAuthCancellation(cancellationToken));
          logNetworkEvent("account.add", {
            step: "account-upserted",
            storedAccountId: account.accountId,
            organizationId: account.organizationId,
            email: account.email,
            planType: account.planType,
            accountName: account.accountName,
            accountStructure: account.accountStructure
          });
          const result = await refreshImportedAccountQuota(this.repo, account.id);
          this.view.refresh();
          logNetworkEvent("account.add", {
            step: "initial-refresh-finished",
            accountId: account.id,
            quotaOk: !result.error,
            quotaError: result.error?.message
          });

          if (result.error) {
            void vscode.window.showWarningMessage(copy.addedButQuotaFailed(account.email, result.error.message));
          } else {
            void vscode.window.showInformationMessage(copy.addedAndRefreshed(account.email));
          }
        },
        { cancellable: true }
      );
    } catch (error) {
      if (isOauthCancelled(error)) {
        logNetworkEvent("account.add", {
          step: "cancelled",
          message: getErrorMessage(error)
        });
        return;
      }
      logNetworkEvent("account.add", {
        step: "failed",
        message: getErrorMessage(error)
      });
      void vscode.window.showErrorMessage(copy.addAccountFailed(getErrorMessage(error)));
    }
  }

  async importCurrentAuth(): Promise<void> {
    const copy = getCommandCopy();
    await this.withProgress(copy.progressImportCurrent, () => importCurrentAccount(this.repo, this.view, {
      success: copy.importedAndRefreshed,
      partial: copy.importedButQuotaFailed
    }));
  }

  async reauthorizeAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRefreshAccount));
    if (!account) {
      return;
    }

    await this.withProgress(
      copy.progressAddAccount,
      async (_progress, cancellationToken) => {
        const workspaceId = account.quotaError?.code === "workspace_identity_mismatch" ? account.accountId : undefined;
        const updated = await this.repo.reauthorizeAccount(account.id, () => loginWithOAuth(cancellationToken, workspaceId),
          () => checkOAuthCancellation(cancellationToken));
        if (!updated) {
          return;
        }
        if (updated.isActive) {
          this.view.markObservedAuthIdentity?.(updated.id);
        }

        const result = await refreshImportedAccountQuota(this.repo, updated.id);
        this.view.refresh();

        if (result.error) {
          void vscode.window.showWarningMessage(copy.importedButQuotaFailed(updated.email, result.error.message));
          return;
        }

        if (updated.isActive && needsWindowReloadForAccount(updated.id)) {
          const choice = await vscode.window.showInformationMessage(
            copy.switchedAndAskReload(updated.email),
            copy.reloadNow,
            copy.later
          );
          if (choice === copy.reloadNow) {
            await vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
          return;
        }

        void vscode.window.showInformationMessage(copy.importedAndRefreshed(updated.email));
      },
      { cancellable: true }
    );
  }

  async switchAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickSwitchAccount(copy.pickActivateAccount));
    if (!account) {
      return;
    }

    if (account.isActive) {
      void vscode.window.showInformationMessage(copy.alreadyActive(formatAccountToastLabel(account)));
      return;
    }

    await this.withProgress(copy.progressSwitch(account.email), async () => {
      await this.repo.switchAccount(account.id);
    });
    this.view.markObservedAuthIdentity?.(account.id);

    await handleCodexAppRestartPreference({ allowManualPrompt: true });
    this.view.refresh();
    await promptWindowReloadForAccount(account);
  }

  async refreshQuota(item?: CodexAccountRecord): Promise<boolean | undefined> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRefreshAccount));
    if (!account) {
      return;
    }

    return refreshSingleQuota(this.repo, this.view, account.id);
  }

  async refreshAllQuotas(options?: { silent?: boolean; forceRefresh?: boolean; backgroundPlanTypes?: readonly string[] }): Promise<void> {
    const copy = getCommandCopy();
    const saved = await this.repo.listAccounts();
    const plans = options?.silent && options.backgroundPlanTypes ? new Set(options.backgroundPlanTypes) : undefined;
    const current = getCurrentWindowRuntimeAccountId();
    // A plan filter skips background requests without disqualifying otherwise healthy backups.
    const skippedIds = new Set<string>();
    const accounts = plans ? saved.filter((account) => {
      const plan = resolveAccountPlanCategory(account);
      const key = AUTO_REFRESH_PLANS.find((item) => item === plan) ?? "other";
      if (account.isActive || account.id === current || plans.has(key)) {
        return true;
      }
      skippedIds.add(account.id);
      return false;
    }) : saved;
    const refreshedIds = new Set<string>();
    let failed = 0;
    const refreshAll = async (progress?: vscode.Progress<{ message?: string; increment?: number }>) => {
      let started = 0;
      await runWithConcurrencyLimit(
        accounts,
        options?.silent ? REFRESH_ALL_SILENT_CONCURRENCY : REFRESH_ALL_MANUAL_CONCURRENCY,
        async (account) => {
          started += 1;
          progress?.report({ message: copy.refreshingStep(started, accounts.length, account.email) });
          if (options?.silent) {
            const refreshed = await refreshSingleQuotaSafely(this.repo, this.view, account.id, {
              forceRefresh: options.forceRefresh
            });
            if (refreshed) {
              refreshedIds.add(account.id);
            }
            return;
          }
          try {
            const refreshed = await refreshSingleQuota(this.repo, this.view, account.id, {
              announce: false,
              forceRefresh: options?.forceRefresh ?? true,
              refreshView: false,
              warnQuota: false
            });
            if (refreshed) {
              refreshedIds.add(account.id);
            } else {
              failed += 1;
            }
          } catch (error) {
            failed += 1;
            console.warn(`[codexAccounts] refresh all failed for ${account.email}:`, error);
          }
        },
        { delayMs: options?.silent ? REFRESH_ALL_SILENT_DELAY_MS : REFRESH_ALL_MANUAL_DELAY_MS }
      );
    };

    if (options?.silent) {
      await refreshAll();
    } else {
      await this.withProgress(copy.progressRefreshAll, refreshAll);
    }

    this.view.refresh();
    const switched = await maybeAutoSwitchForActiveQuota(this.repo, this.view, refreshedIds, skippedIds);
    if (!switched) {
      await maybeWarnForActiveQuota(this.repo, refreshedIds);
    }
    if (!options?.silent) {
      const message = failed > 0 ? copy.refreshAllSummary(refreshedIds.size, failed) : copy.refreshedCount(refreshedIds.size);
      if (failed > 0) {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    }
  }

  async removeAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickRemoveAccount));
    if (!account) {
      return;
    }

    const confirmed = await vscode.window.showWarningMessage(
      copy.confirmRemove(account.email),
      { modal: true },
      copy.remove
    );
    if (confirmed !== copy.remove) {
      return;
    }

    await this.repo.removeAccount(account.id);
    this.view.refresh();
  }

  async toggleStatusBarAccount(item?: CodexAccountRecord): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickStatusAccount));
    if (!account) {
      return;
    }

    if (account.isActive) {
      void vscode.window.showInformationMessage(copy.activeAlwaysInStatus);
      return;
    }

    try {
      const updated = await this.repo.setStatusBarVisibility(account.id, !account.showInStatusBar);
      this.view.refresh();
      const accountLabel = formatAccountToastLabel(updated);
      void vscode.window.showInformationMessage(
        updated.showInStatusBar ? copy.addedToStatus(accountLabel) : copy.removedFromStatus(accountLabel)
      );
    } catch (error) {
      void vscode.window.showWarningMessage(getErrorMessage(error));
    }
  }

  async openDetails(item?: CodexAccountRecord, options?: { privacyMode?: boolean }): Promise<void> {
    const copy = getCommandCopy();
    const account = item ?? (await this.pickAccount(copy.pickInspectAccount));
    if (!account) {
      return;
    }

    openDetailsPanel(this.context, this.repo, account, options);
  }

  async openCodexHome(): Promise<void> {
    const codexHome = getCodexHome();
    await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(path.join(codexHome, "auth.json")));
  }

  showQuotaSummary(): void {
    openQuotaSummaryPanel(this.context, this.repo);
  }

  async restoreAccountsFromBackup(): Promise<void> {
    const translate = t();
    try {
      const restored = await this.repo.restoreIndexFromLatestBackup();
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromBackupSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromBackupFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  async restoreAccountsFromAuthJson(): Promise<void> {
    const translate = t();
    try {
      const restored = await this.repo.restoreAccountsFromAuthFile();
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromAuthSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromAuthFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  async restoreAccountsFromSharedJson(): Promise<void> {
    const translate = t();
    try {
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: {
          JSON: ["json"]
        },
        openLabel: "Select JSON File"
      });
      if (!picked?.[0]) {
        return;
      }

      const raw = await vscode.workspace.fs.readFile(picked[0]);
      const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as unknown;
      const restored = await this.repo.restoreAccountsFromSharedJson(parsed);
      this.view.refresh();
      void vscode.window.showInformationMessage(
        translate("message.restoreFromSharedSuccess", {
          count: restored.restoredCount
        })
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        translate("message.restoreFromSharedFailed", {
          message: getErrorMessage(error)
        })
      );
    }
  }

  private async pickAccount(placeHolder: string): Promise<CodexAccountRecord | undefined> {
    const accounts = await this.repo.listAccounts();
    if (!accounts.length) {
      void vscode.window.showInformationMessage(getCommandCopy().noAccounts);
      return undefined;
    }

    const selected = await vscode.window.showQuickPick(
      accounts.map((account) => ({
        label: account.email,
        description: `${account.planType ?? "unknown"}${account.isActive ? " · active" : ""}`,
        account
      })),
      { placeHolder }
    );

    return selected?.account;
  }

  private async pickSwitchAccount(placeHolder: string): Promise<CodexAccountRecord | undefined> {
    const accounts = await this.repo.listAccounts();
    if (!accounts.length) {
      void vscode.window.showInformationMessage(getCommandCopy().noAccounts);
      return undefined;
    }

    const _t = t();
    const selected = await vscode.window.showQuickPick(
      accounts.map((account) => ({
        label: account.email,
        description: buildSwitchPickerDescription(account, _t("account.current")),
        detail: buildSwitchPickerDetail(
          account,
          _t("quota.hourly"),
          resolveLongQuotaLabel(
            account.planType,
            account.quotaSummary?.weeklyWindowMinutes,
            getLanguage(),
            _t("quota.weekly")
          )
        ),
        account
      })),
      {
        placeHolder,
        matchOnDescription: true,
        matchOnDetail: true
      }
    );

    return selected?.account;
  }

  private async withProgress(
    title: string,
    callback: (
      progress: vscode.Progress<{ message?: string; increment?: number }>,
      token: vscode.CancellationToken
    ) => Promise<void>,
    options?: { cancellable?: boolean }
  ): Promise<void> {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: options?.cancellable ?? false
      },
      callback
    );
  }
}

function isOauthCancelled(error: unknown): boolean {
  return getErrorMessage(error).toLowerCase().includes("cancelled");
}

function buildSwitchPickerDescription(account: CodexAccountRecord, currentLabel: string): string {
  const parts = [account.accountName?.trim(), account.planType?.trim()];
  if (account.isActive) {
    parts.push(currentLabel);
  }

  return parts.filter(Boolean).join(" · ");
}

function buildSwitchPickerDetail(account: CodexAccountRecord, hourlyLabel: string, weeklyLabel: string): string {
  const quota = account.quotaSummary;
  const parts = [
    ...(quota?.hourlyWindowPresent ? [`${hourlyLabel} ${formatQuickPickQuota(quota.hourlyPercentage)}`] : []),
    ...(quota?.weeklyWindowPresent ? [`${weeklyLabel} ${formatQuickPickQuota(quota.weeklyPercentage)}`] : [])
  ];
  return parts.join(" · ");
}

function formatQuickPickQuota(value: number | undefined): string {
  return typeof value === "number" ? `${value}%` : "--";
}
