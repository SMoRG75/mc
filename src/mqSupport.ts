/**
 * *Mainframe Commander: Install MQ Support* — IBM's ibmmq package, and the MQ
 * client its install script fetches, put with npm in the folder the MQ panes
 * load them from (`mc.mq.modulePath`, or `~/.mainframe-commander/mq`).
 *
 * mc ships neither: the client is IBM's, under IBM's licence, and both are
 * for those who use MQ. So they are fetched on request, with the user told
 * what comes from where first, npm's own output in mc's log, and the panes
 * listed again when it is done.
 */
import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from './core/log';
import { mqModuleFolder, resolveIbmmq } from './mq/client';
import { allowingIbmmq, IBMMQ_SPEC, NPM_ARGS, npmMissing } from './mq/install';

export async function installMqSupport(afterwards: () => Promise<void>): Promise<void> {
  const folder = mqModuleFolder();
  const install = 'Install';
  const answer = await vscode.window.showInformationMessage(
    'Install MQ support?',
    {
      modal: true,
      detail: `npm installs IBM's ibmmq package (${IBMMQ_SPEC}) in ${folder}. On Windows and Linux x64, its install `
        + 'script also downloads IBM\'s MQ Redistributable Client from ibm.com — about 45 MB, under IBM\'s licence, '
        + 'which it unpacks beside the package. It needs Node.js with npm, and takes a minute or two.',
    },
    install,
  );
  if (answer !== install) return;

  const manifestPath = path.join(folder, 'package.json');
  try {
    fs.mkdirSync(folder, { recursive: true });
    const existing = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : undefined;
    const manifest = allowingIbmmq(existing);
    if (manifest === undefined) {
      void vscode.window.showErrorMessage(
        `${manifestPath} is not a JSON object, so MQ support is not installed there.`,
        { modal: true, detail: 'Fix or remove the file, or point mc.mq.modulePath at another folder, and try again.' },
      );
      return;
    }
    if (manifest !== existing) fs.writeFileSync(manifestPath, manifest);
  } catch (err) {
    void vscode.window.showErrorMessage(`MQ support cannot be installed in ${folder}: ${(err as Error).message}`);
    return;
  }

  log.info(`MQ support: npm ${NPM_ARGS.join(' ')} in ${folder}`);
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Installing MQ support', cancellable: true },
    (progress, token) => runNpm(folder, token, (line) => progress.report({ message: line.slice(0, 80) })),
  );

  if (result.cancelled) {
    void vscode.window.showInformationMessage('MQ support was not installed: the install was cancelled.');
    return;
  }
  if (npmMissing(result.code, result.output)) {
    const get = 'Get Node.js';
    const choice = await vscode.window.showErrorMessage(
      'npm was not found, so MQ support was not installed.',
      { modal: true, detail: 'Install Node.js (the LTS version, which includes npm) from nodejs.org, restart VS Code so it finds npm, and run Install MQ Support again.' },
      get,
    );
    if (choice === get) void vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/'));
    return;
  }
  if (result.code !== 0) {
    const show = 'Show Log';
    const choice = await vscode.window.showErrorMessage(
      `npm could not install MQ support (exit code ${result.code}).`, show,
    );
    if (choice === show) void vscode.commands.executeCommand('mc.showLog');
    return;
  }
  if (!resolveIbmmq(folder)) {
    void vscode.window.showErrorMessage(`npm finished, but there is no ibmmq in ${folder}. The log has what npm said.`);
    return;
  }
  // The client comes with ibmmq's install script, where IBM has one to give.
  const client = fs.existsSync(path.join(folder, 'node_modules', 'ibmmq', 'redist'));
  if (!client && process.platform !== 'darwin') {
    void vscode.window.showWarningMessage(
      'ibmmq is installed, but npm did not fetch the MQ client with it.',
      { modal: true, detail: 'An MQ client installed by other means is used if there is one. Otherwise the log has what npm said: a proxy, or MQIJS_NOREDIST set, keeps the download from happening.' },
    );
  } else {
    void vscode.window.showInformationMessage(`MQ support is installed in ${folder}.`);
  }
  await afterwards();
}

/** npm, in `folder`, its output to the log a line at a time. */
function runNpm(
  folder: string, token: vscode.CancellationToken, report: (line: string) => void,
): Promise<{ code: number | null; output: string; cancelled: boolean }> {
  return new Promise((resolve) => {
    let output = '';
    let cancelled = false;
    // Through a shell, as npm on Windows is npm.cmd; the arguments are mc's own.
    const child = spawn('npm', [...NPM_ARGS], { cwd: folder, shell: true, windowsHide: true });
    const take = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      output += text;
      for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        log.info(`npm: ${line}`);
        report(line);
      }
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    token.onCancellationRequested(() => {
      cancelled = true;
      child.kill();
    });
    child.on('error', (err) => {
      output += String(err);
      resolve({ code: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : null, output, cancelled });
    });
    child.on('close', (code) => resolve({ code, output, cancelled }));
  });
}
