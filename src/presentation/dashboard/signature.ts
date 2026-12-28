import type { DashboardState } from "../../domain/dashboard/types";

export function buildDashboardStateSignature(state: DashboardState): string {
  const accountSignature = state.accounts
    .map((account) =>
      [
        account.id,
        account.email,
        account.displayName,
        account.accountName ?? "",
        account.planTypeLabel,
        account.workspaceLabel ?? "",
        account.creditsText ?? "",
        account.subscriptionText ?? "",
        account.subscriptionTitle ?? "",
        account.subscriptionColor ?? "",
        account.accountId ?? "",
        account.organizationId ?? "",
        account.userId ?? "",
        account.tags.join(","),
        account.isActive ? "1" : "0",
        account.isCurrentWindowAccount ? "1" : "0",
        account.showInStatusBar ? "1" : "0",
        account.lastQuotaAt ?? 0,
        account.quotaRefreshFailed ? "1" : "0",
        account.quotaWorkspaceMismatch ? "1" : "0",
        account.quotaHttpStatus ?? "",
        account.quotaRetryAt ?? "",
        account.resetCreditsAvailable ?? "",
        account.resetCreditsNextExpiresAt ?? "",
        account.resetRedemptionPending ? "1" : "0",
        account.resetRedemptionCreditId ?? "",
        account.healthKind,
        account.healthMessage ?? "",
        account.dismissedHealth ? "1" : "0",
        account.lastTokenCheckAt ?? "",
        account.lastTokenRefreshAt ?? "",
        account.lastTokenRefreshError ?? "",
        account.autoSwitchLockedUntil ?? "",
        account.metrics
          .filter((metric) => metric.visible)
          .map(
            (metric) =>
              `${metric.key}:${metric.percentage ?? ""}:${metric.requestsLeft ?? ""}:${metric.requestsLimit ?? ""}:${metric.resetAt ?? ""}`
          )
          .join(",")
      ].join(":")
    )
    .join("|");
  const announcementSignature = [
    state.announcements.unreadIds.join(","),
    state.announcements.popupAnnouncement?.id ?? "",
    state.announcements.announcements
      .map(
        (item) =>
          `${item.id}:${item.title}:${item.summary}:${item.createdAt}:${item.releaseVersion ?? ""}:${item.restartRequired ? "1" : "0"}:${item.restartHint ?? ""}:${item.pinned ? "1" : "0"}`
      )
      .join("|")
  ].join(":");

  return [
    state.lang,
    state.panelTitle,
    state.brandSub,
    state.settings.dashboardTheme,
    state.settings.displayLanguage,
    state.settings.autoRefreshMinutes,
    state.settings.autoRefreshPlanTypes?.join(",") ?? "",
    state.settings.autoSwitchEnabled ? "1" : "0",
    state.settings.hourlyQuotaControlEnabled ? "1" : "0",
    state.settings.autoSwitchReloadWindowEnabled ? "1" : "0",
    state.settings.autoSwitchHourlyThreshold,
    state.settings.autoSwitchWeeklyThreshold,
    state.settings.autoSwitchLockMinutes,
    state.settings.quotaWarningEnabled ? "1" : "0",
    state.settings.quotaWarningThreshold,
    state.settings.quotaGreenThreshold,
    state.settings.quotaYellowThreshold,
    state.tokenAutomation.enabled ? "1" : "0",
    state.tokenAutomation.lastCheckAt ?? "",
    state.tokenAutomation.nextCheckAt ?? "",
    state.tokenAutomation.lastRefreshAt ?? "",
    state.tokenAutomation.lastFailureMessage ?? "",
    state.indexHealth.status,
    state.indexHealth.availableBackups,
    state.indexHealth.lastRestoreSource ?? "",
    state.indexHealth.lastErrorMessage ?? "",
    state.indexHealth.lastRecoveredAt ?? "",
    JSON.stringify(state.wakeup ?? null),
    announcementSignature,
    accountSignature
  ].join("||");
}
