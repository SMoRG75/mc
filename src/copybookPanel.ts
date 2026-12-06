import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CopybookClientMessage, CopybookHostMessage } from './shared/copybookProtocol';
import { CopybookModel, type CopybookView, type LayoutSettings, type TemplateSettings } from './core/copybookModel';
import { describeError } from './core/errors';
import { log } from './core/log';
import { writeTemplateFile } from './core/templateFile';

const VIEW_TYPE = 'mainframeCommanderCopybook';

/**
 * Templates, by the copybook they were made on and then by name: every data
 * set laid out by that copybook can use them, as File Manager's templates go
 * with the copybook rather than the data.
 */
const TEMPLATES = 'copybooks.templates';
/** Which template each tab — data set and copybook — last had in use, so Alt+F3 opens on it again. */
const TEMPLATE_IN_USE = 'copybooks.templateInUse';
/** How many of those are kept; the oldest go first. */
const IN_USE_KEPT = 200;
/** Where Export… last wrote a template, to offer the same folder next time. */
const EXPORT_FOLDER = 'copybooks.exportFolder';

/** Where a tab keeps what it remembers, and under what. */
export interface CopybookPlace {
  extensionUri: vscode.Uri;
  state: vscode.Memento;
  /** The tab: the data set and the copybook. */
  key: string;
  /** The copybook alone, which its templates are filed under. */
  copybookKey: string;
}

/**
 * Records shown through a copybook, in an editor tab of its own.
 *
 * One tab per data set and copybook: Alt+F3 on the same pair again brings the
 * tab back with the data read afresh, rather than opening a second copy.
 */
export class CopybookPanel {
  private static readonly open = new Map<string, CopybookPanel>();

  private readonly model: CopybookModel;

  static show(place: CopybookPlace, view: CopybookView): void {
    const existing = CopybookPanel.open.get(place.key);
    if (existing) {
      const before = existing.model.sharedTemplate();
      existing.model.replace(view);
      // A template file someone has changed since: the tab using it takes the change.
      const shared = view.shared;
      if (shared && existing.model.templateName() === shared.name
        && JSON.stringify(before?.settings) !== JSON.stringify(shared.settings)) {
        existing.model.apply(shared.name, shared.settings);
      }
      existing.model.templates = existing.names();
      existing.panel.reveal(undefined, false);
      existing.post(existing.model.init());
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE, `${view.dataName} ⟨${view.copybookName}⟩`, vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(place.extensionUri, 'dist', 'webview')],
      },
    );
    CopybookPanel.open.set(place.key, new CopybookPanel(panel, place, view));
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly place: CopybookPlace,
    view: CopybookView,
  ) {
    this.model = new CopybookModel(view);
    this.model.templates = this.names();
    // The template last used on this tab; else the one the file carries, if it is a template file.
    const inUse = this.inUse()[place.key];
    const settings = inUse === undefined ? undefined : this.lookup(inUse);
    const shared = view.shared;
    if (inUse !== undefined && settings) this.model.apply(inUse, settings);
    else if (shared) this.model.apply(shared.name, shared.settings);
    panel.webview.html = this.html();
    panel.webview.onDidReceiveMessage((msg: CopybookClientMessage) => {
      void this.receive(msg).catch((err: unknown) => {
        const { message, detail } = describeError(err);
        log.error(message, detail);
        void vscode.window.showErrorMessage(message);
      });
    });
    panel.onDidDispose(() => CopybookPanel.open.delete(place.key));
  }

  private async receive(msg: CopybookClientMessage): Promise<void> {
    switch (msg.type) {
      case 'useTemplate':
        await this.useTemplate(msg.name);
        return;
      case 'saveTemplate':
        await this.saveTemplate();
        return;
      case 'deleteTemplate':
        await this.deleteTemplate(msg.name);
        return;
      case 'identify':
        await this.identify();
        return;
      case 'exportTemplate':
        await this.exportTemplate();
        return;
      default: {
        const answer = this.model.answer(msg);
        if (answer) this.post(answer);
      }
    }
  }

  /**
   * File Manager's record identification criteria, for the layout on screen:
   * a condition on its own fields, in the filter's language. Checked as it is
   * typed, so a name misspelt is caught before anything is decoded.
   */
  private async identify(): Promise<void> {
    const layout = this.model.layoutName();
    const text = await vscode.window.showInputBox({
      title: `Which records are ${layout}?`,
      prompt: `A condition on ${layout}'s fields, such as REC-TYPE = 'H'. A record is the first layout it matches; `
        + 'a layout left empty takes the records no other claims.',
      value: this.model.identifyText(),
      placeHolder: "REC-TYPE = 'H'",
      validateInput: (value) => this.model.checkIdentify(value),
    });
    if (text === undefined) return;
    this.model.setIdentify(text);
    this.post(this.model.init());
  }

  private async useTemplate(name: string): Promise<void> {
    const settings = name ? this.lookup(name) : undefined;
    if (name && !settings) {
      void vscode.window.showWarningMessage(`There is no template ${name} for ${this.copybookName()} any more.`);
      this.refreshTemplates();
      return;
    }
    this.model.apply(name, settings);
    await this.rememberInUse(name);
    this.post(this.model.init());
  }

  /** Named by the user; saving under a name another template has replaces that one, once they say so. */
  private async saveTemplate(): Promise<void> {
    const templates = this.templates();
    const current = this.model.templateName();
    const name = (await vscode.window.showInputBox({
      title: `Save a template for ${this.copybookName()}`,
      prompt: 'For each layout the fields shown, the filter and which records are its, under a name. '
        + 'Every data set viewed through this copybook can use it.',
      value: current === this.model.sharedTemplate()?.name ? '' : current,
      validateInput: (value) => {
        if (value.trim() === '') return 'A template needs a name.';
        if (value.trim() === this.model.sharedTemplate()?.name) {
          return `${value.trim()} is the template in the copybook file. Save this one under another name, or Export… a new file.`;
        }
        return undefined;
      },
    }))?.trim();
    if (!name) return;
    if (templates[name] && name !== current) {
      const replace = await vscode.window.showWarningMessage(
        `There is a template ${name} for ${this.copybookName()} already. Replace it?`, { modal: true }, 'Replace',
      );
      if (replace !== 'Replace') return;
    }
    await this.storeTemplates({ ...templates, [name]: this.model.settings() });
    this.model.saved(name);
    await this.rememberInUse(name);
    CopybookPanel.refreshAll(this.place.copybookKey);
  }

  private async deleteTemplate(name: string): Promise<void> {
    const templates = this.templates();
    if (name === this.model.sharedTemplate()?.name) {
      void vscode.window.showInformationMessage(
        `Template ${name} is written in the copybook file ${this.copybookName()} itself. Change or delete the file to be rid of it.`,
      );
      return;
    }
    if (!templates[name]) return;
    const answer = await vscode.window.showWarningMessage(
      `Delete template ${name} for ${this.copybookName()}?`,
      { modal: true, detail: 'Every data set viewed through this copybook loses it. The fields and filter shown now stay as they are.' },
      'Delete',
    );
    if (answer !== 'Delete') return;
    const { [name]: _gone, ...rest } = templates;
    await this.storeTemplates(rest);
    for (const panel of CopybookPanel.open.values()) {
      if (panel.place.copybookKey === this.place.copybookKey) panel.model.forget(name);
    }
    CopybookPanel.refreshAll(this.place.copybookKey);
  }

  /** Every open tab on this copybook lists the templates as they now are. */
  private static refreshAll(copybookKey: string): void {
    for (const panel of CopybookPanel.open.values()) {
      if (panel.place.copybookKey === copybookKey) panel.refreshTemplates();
    }
  }

  private refreshTemplates(): void {
    this.model.templates = this.names();
    this.post(this.model.init());
  }

  /**
   * Writes the copybook with the template in front of it, to a file of the
   * user's choosing: from there F5 takes it to a library the team reads, and
   * Alt+F3 with the cursor on it lays data out with the template applied.
   */
  private async exportTemplate(): Promise<void> {
    const name = (await vscode.window.showInputBox({
      title: `Export a template for ${this.copybookName()}`,
      prompt: 'The copybook, with the fields, filter and identification of each layout written in front of it as '
        + 'comments. Still a copybook: copy it with F5 to a library your team reads.',
      value: this.model.templateName(),
      validateInput: (value) => (value.trim() === '' ? 'A template needs a name.' : undefined),
    }))?.trim();
    if (!name) return;
    const folder = this.place.state.get<string>(EXPORT_FOLDER);
    const fileName = `${name.replace(/[^A-Za-z0-9#@$_-]+/g, '-').toUpperCase()}.cpy`;
    const target = await vscode.window.showSaveDialog({
      title: `Export template ${name}`,
      defaultUri: folder ? vscode.Uri.joinPath(vscode.Uri.file(folder), fileName) : vscode.Uri.file(path.join(os.homedir(), fileName)),
      filters: { Copybook: ['cpy', 'cbl', 'cob', 'txt'], 'All files': ['*'] },
      saveLabel: 'Export',
    });
    if (!target) return;
    const text = writeTemplateFile(name, this.model.settings(), this.model.copybookSource());
    await vscode.workspace.fs.writeFile(target, Buffer.from(text, 'utf8'));
    if (target.scheme === 'file') await this.place.state.update(EXPORT_FOLDER, path.dirname(target.fsPath));
    void vscode.window.showInformationMessage(
      `Template ${name} is in ${path.basename(target.fsPath)}. Copy it with F5 to a library others read; `
      + 'Alt+F3 with the cursor on it in the other pane lays a data set out with it.',
    );
  }

  /** The templates to list: those saved here, and the one the file carries. */
  private names(): string[] {
    const names = Object.keys(this.templates());
    const shared = this.model.sharedTemplate();
    return shared && !names.includes(shared.name) ? [...names, shared.name] : names;
  }

  /** A template by name: the file's own first, since saving under its name here is refused. */
  private lookup(name: string): TemplateSettings | undefined {
    const shared = this.model.sharedTemplate();
    return shared?.name === name ? shared.settings : this.templates()[name];
  }

  private copybookName(): string {
    return this.model.copybookName();
  }

  private templates(): Record<string, TemplateSettings> {
    const all = this.place.state.get<unknown>(TEMPLATES);
    const mine = all && typeof all === 'object' ? (all as Record<string, unknown>)[this.place.copybookKey] : undefined;
    if (!mine || typeof mine !== 'object') return {};
    const out: Record<string, TemplateSettings> = {};
    for (const [name, value] of Object.entries(mine as Record<string, unknown>)) {
      const settings = asTemplate(value);
      if (settings) out[name] = settings;
    }
    return out;
  }

  private async storeTemplates(templates: Record<string, TemplateSettings>): Promise<void> {
    const stored = this.place.state.get<unknown>(TEMPLATES);
    const all = stored && typeof stored === 'object' ? { ...(stored as Record<string, unknown>) } : {};
    if (Object.keys(templates).length > 0) all[this.place.copybookKey] = templates;
    else delete all[this.place.copybookKey];
    await this.place.state.update(TEMPLATES, Object.keys(all).length > 0 ? all : undefined);
  }

  private inUse(): Record<string, string> {
    const stored = this.place.state.get<unknown>(TEMPLATE_IN_USE);
    if (!stored || typeof stored !== 'object') return {};
    return Object.fromEntries(Object.entries(stored as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  }

  /** Re-inserted so the order is most recent last, and the oldest are the ones let go. */
  private async rememberInUse(name: string): Promise<void> {
    const { [this.place.key]: _old, ...rest } = this.inUse();
    const kept = Object.entries(name ? { ...rest, [this.place.key]: name } : rest).slice(-IN_USE_KEPT);
    await this.place.state.update(TEMPLATE_IN_USE, kept.length > 0 ? Object.fromEntries(kept) : undefined);
  }

  private post(message: CopybookHostMessage): void {
    void this.panel.webview.postMessage(message);
  }

  private html(): string {
    const webview = this.panel.webview;
    const asset = (file: string) => webview.asWebviewUri(
      vscode.Uri.joinPath(this.place.extensionUri, 'dist', 'webview', file),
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

/**
 * A stored template, in either of its shapes: the first templates had one
 * layout's fields and filter at the top, before each layout had its own.
 */
function asTemplate(value: unknown): TemplateSettings | undefined {
  const t = value as Record<string, unknown> | undefined;
  if (!t || typeof t !== 'object' || typeof t.layout !== 'string') return undefined;
  if (t.layouts && typeof t.layouts === 'object') {
    const layouts: Record<string, LayoutSettings> = {};
    for (const [name, l] of Object.entries(t.layouts as Record<string, unknown>)) {
      const settings = asLayout(l);
      if (settings) layouts[name] = settings;
    }
    return { layout: t.layout, layouts };
  }
  const old = asLayout({ ...t, identify: '' });
  return old ? { layout: t.layout, layouts: { [t.layout]: old } } : undefined;
}

function asLayout(value: unknown): LayoutSettings | undefined {
  const l = value as Record<string, unknown> | undefined;
  if (!l || typeof l !== 'object' || typeof l.filter !== 'string' || !Array.isArray(l.hidden)) return undefined;
  return {
    hidden: l.hidden.filter((h): h is string => typeof h === 'string'),
    filter: l.filter,
    identify: typeof l.identify === 'string' ? l.identify : '',
  };
}
