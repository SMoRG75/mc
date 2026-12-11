/**
 * What *Install MQ Support* does, apart from VS Code: the folder's
 * package.json, and the npm command run in it.
 *
 * `npm install ibmmq` fetches IBM's Redistributable Client in ibmmq's own
 * install script, on Windows and Linux x64, and unpacks it beside the package,
 * where ibmmq looks first. npm 12 runs no install script unless the project
 * allows it in its package.json, and `--allow-scripts` on the command line is
 * refused in a project — so the folder gets a package.json that allows
 * ibmmq's before npm is run. Older npm ignores the field and runs the script
 * anyway.
 */
import { IBMMQ_MAJOR } from './client';

/** What npm is asked to install: the major version mc is tested against, the newest of it. */
export const IBMMQ_SPEC = `ibmmq@${IBMMQ_MAJOR}`;

/** `npm install ibmmq@2`, quietly about audits and funding, which mean nothing here. */
export const NPM_ARGS: readonly string[] = ['install', IBMMQ_SPEC, '--no-audit', '--no-fund'];

/**
 * The folder's package.json, as text, with ibmmq allowed to run its install
 * scripts: one of its own when there is none, or the one there with that
 * added — what else the user keeps in it stays. A file that is not a JSON
 * object is not overwritten: undefined, and the caller says so.
 */
export function allowingIbmmq(existing: string | undefined): string | undefined {
  let manifest: Record<string, unknown> = {
    private: true,
    description: 'IBM MQ support for Mainframe Commander: IBM\'s ibmmq package, and the MQ client its install script fetches.',
  };
  if (existing !== undefined && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    manifest = parsed as Record<string, unknown>;
  }
  const allowed = manifest.allowScripts && typeof manifest.allowScripts === 'object' && !Array.isArray(manifest.allowScripts)
    ? manifest.allowScripts as Record<string, unknown>
    : {};
  return `${JSON.stringify({ ...manifest, allowScripts: { ...allowed, ibmmq: true } }, null, 2)}\n`;
}

/** Whether an npm run failed because there is no npm: the shell's own words for a command it cannot find. */
export function npmMissing(code: number | null, output: string): boolean {
  if (code === 9009 || code === 127) return true;
  return /'npm' is not recognized|npm: (command )?not found|The term 'npm' is not recognized/i.test(output);
}
