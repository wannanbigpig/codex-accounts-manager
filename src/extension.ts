import { createRequire } from "node:module";
import * as vscode from "vscode";
import { AccountsWorkbench } from "./presentation/workbench/accountsWorkbench";
import { setDevelopmentAccountFetch } from "./utils/network";
import {
  disposeCodexProxyEnvironment,
  getCodexProxyConfigurationError,
  initializeCodexProxyEnvironment
} from "./infrastructure/config/proxyEnvironment";

let workbench: AccountsWorkbench | undefined;

/**
 * 激活扩展
 *
 * @param context - 扩展上下文
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  await initializeCodexProxyEnvironment();
  // Under the macOS extension debugger VS Code's fetch can stall loading system
  // certificates before it dispatches the request or observes AbortSignal.
  if (context.extensionMode === vscode.ExtensionMode.Development && process.platform === "darwin" && process.versions["electron"]) {
    try {
      const { net } = createRequire(__filename)("electron") as { net?: { fetch: typeof fetch } };
      if (net?.fetch) {
        setDevelopmentAccountFetch((input, init) => vscode.workspace.getConfiguration("http").get<string>("proxy")?.trim()
          ? fetch(input, init) : net.fetch(input, init));
      }
    } catch {
      // Some extension hosts do not expose Electron's network API.
    }
  }
  const proxyError = getCodexProxyConfigurationError();
  if (proxyError) {
    void vscode.window.showErrorMessage(`[Codex Accounts Manager] ${proxyError.message}`);
  }
  workbench = new AccountsWorkbench(context);
  await workbench.activate();
}

/**
 * 停用扩展
 */
export function deactivate(): void {
  setDevelopmentAccountFetch(undefined);
  workbench?.dispose();
  workbench = undefined;
  disposeCodexProxyEnvironment();
}
