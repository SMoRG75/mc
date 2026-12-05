import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { CopybookClientMessage, CopybookHostMessage } from './shared/copybookProtocol';
import { CopybookModel, type CopybookView } from './core/copybookModel';
import { describeError } from './core/errors';
import { log } from './core/log';

const VIEW_TYPE = 'mainframeCommanderCopybook';

/**
 * Records shown through a copybook, in an editor tab of its own.
 *
 * One tab per data set and copybook: Alt+F3 on the same pair again brings the
 * tab back with the data read afresh, rather than opening a second copy.
 */
export class CopybookPanel {
  private static readonly open = new Map<string, CopybookPanel>();

  private readonly model: CopybookModel;

  static show(extensionUri: vscode.Uri, key: string, view: CopybookView): void {
    const existing = CopybookPanel.open.get(key);
    if (existing) {
      existing.model.replace(view);
      existing.panel.reveal(undefined, false);
      existing.post(existing.model.init());
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE, `${view.dataName} ⟨${view.copybookName}⟩`, vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      },
    );
    CopybookPanel.open.set(key, new CopybookPanel(panel, extensionUri, view, key));
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    view: CopybookView,
    key: string,
  ) {
    this.model = new CopybookModel(view);
    panel.webview.html = this.html();
    panel.webview.onDidReceiveMessage((msg: CopybookClientMessage) => {
      try {
        const answer = this.model.answer(msg);
        if (answer) this.post(answer);
      } catch (err) {
        const { message, detail } = describeError(err);
        log.error(message, detail);
        void vscode.window.showErrorMessage(message);
      }
    });
    panel.onDidDispose(() => CopybookPanel.open.delete(key));
  }

  private post(message: CopybookHostMessage): void {
    void this.panel.webview.postMessage(message);
  }

  private html(): string {
    const webview = this.panel.webview;
    const asset = (file: string) => webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview', file),
    );
    const nonce = randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';
  style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
<link rel="stylesheet" href="${asset('copybook.css')}">
<title>Copybook view</title>
</head>
<body>
<div id="app"></div>
<script type="module" nonce="${nonce}" src="${asset('copybook.js')}"></script>
</body>
</html>`;
  }
}
