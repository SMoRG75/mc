/**
 * The command line's history, oldest first: shared by the host, which keeps it
 * between sessions, and the webview, which goes through it with the arrow
 * keys and has to be up to date the moment Enter is pressed.
 *
 * Each command is in it once, where it was last used — going back through it
 * should not mean stepping past the same `cd` five times. `history` itself is
 * not kept: it is a way of looking at the list, not something worth running
 * again from it.
 */
export function withCommand(history: readonly string[], line: string, limit: number): string[] {
  const command = line.trim();
  if (!command || isHistoryCommand(command)) return trimmed(history, limit);
  return trimmed([...history.filter((kept) => kept !== command), command], limit);
}

/** The newest `limit`; none at all for 0, which turns keeping it off. */
export function trimmed(history: readonly string[], limit: number): string[] {
  const keep = Math.max(0, Math.floor(limit));
  return keep === 0 ? [] : history.slice(-keep);
}

/** What was stored, if it is a history at all — anything else counts as none. */
export function asHistory(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string' && line.trim() !== '') : [];
}

export function isHistoryCommand(line: string): boolean {
  return /^history(\s|$)/i.test(line.trim());
}
