import { Window } from 'happy-dom';
import type { ClientMessage, HostMessage } from '../../src/shared/protocol';

/**
 * A page for the webview to run in. Import it before anything of the webview's:
 * `webview/vscode.ts` asks for the API, and `webview/index.ts` starts, as they load.
 *
 * Nothing is laid out here, so every size is 0 and only what does not depend
 * on one can be tested.
 */
const window = new Window({ url: 'https://webview.test/' });
window.document.body.innerHTML = '<div id="app"></div>';

/** What the webview has sent the extension host. */
export const sent: ClientMessage[] = [];

Object.assign(globalThis, {
  window, document: window.document,
  FormData: window.FormData, HTMLElement: window.HTMLElement,
  acquireVsCodeApi: () => ({
    postMessage: (message: ClientMessage) => { sent.push(message); },
    getState: () => undefined, setState: () => undefined,
  }),
});

/** A message from the extension host. */
export function receive(message: HostMessage): void {
  window.dispatchEvent(new window.MessageEvent('message', { data: message }));
}

/** A key pressed where the focus is, as `Shift+F5`. */
export function press(name: string): void {
  const parts = name.split('+');
  const key = parts.pop()!;
  const target = window.document.activeElement ?? window.document.body;
  target.dispatchEvent(new window.KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true,
    shiftKey: parts.includes('Shift'), ctrlKey: parts.includes('Ctrl'), altKey: parts.includes('Alt'),
  }));
}

/** Lets what a key set going run up to where it waits. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
