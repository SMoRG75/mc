/**
 * The part of the VS Code API the unit tests reach, in place of the module
 * only an extension host has. `stub` is how a test sets it up and looks at it.
 *
 * Anything not here is undefined, and a test that reaches it fails on it.
 */

interface Document { uri: Uri; isDirty: boolean; getText(): string }
interface Message { text: string; choices: string[] }

export const stub = {
  documents: [] as Document[],
  /** Every warning shown, and what answers the next ones: a button, or undefined for Cancel. */
  warnings: [] as Message[],
  answer: (async () => undefined) as (warning: Message) => Promise<string | undefined>,
  commands: [] as unknown[][],
  /** Messages posted to the panel's webview. */
  posted: [] as { type: string }[],
  /** Sends the panel a message, as its webview would. */
  receive: undefined as ((message: unknown) => void) | undefined,
  config: {} as Record<string, unknown>,
  /** Closes the panel, as the user closing its tab. */
  closePanel: () => {},

  reset(): void {
    stub.documents = [];
    stub.warnings = [];
    stub.answer = async () => undefined;
    stub.commands = [];
    stub.posted = [];
    stub.config = {};
  },
};

export class Uri {
  private constructor(
    readonly scheme: string, readonly authority: string, readonly path: string, readonly query: string,
  ) {}

  static from(parts: { scheme: string; authority?: string; path?: string; query?: string }): Uri {
    return new Uri(parts.scheme, parts.authority ?? '', parts.path ?? '', parts.query ?? '');
  }

  static file(path: string): Uri {
    return new Uri('file', '', path, '');
  }

  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, base.authority, [base.path, ...parts].join('/'), base.query);
  }

  toString(): string {
    return `${this.scheme}://${this.authority}${this.path}?${encodeURIComponent(this.query)}`;
  }
}

export class EventEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>();
  readonly event = (listener: (event: T) => void): Disposable => {
    this.listeners.add(listener);
    return new Disposable(() => this.listeners.delete(listener));
  };

  fire(event: T): void {
    for (const listener of this.listeners) listener(event);
  }
}

export class Disposable {
  constructor(private readonly undo: () => unknown) {}
  dispose(): void { this.undo(); }
}

export class FileSystemError extends Error {
  static FileNotFound(uri: unknown): FileSystemError { return new FileSystemError(`not found: ${String(uri)}`); }
  static NoPermissions(uri: unknown): FileSystemError { return new FileSystemError(`no permissions: ${String(uri)}`); }
  static Unavailable(message: unknown): FileSystemError { return new FileSystemError(String(message)); }
}

export const FileChangeType = { Changed: 1, Created: 2, Deleted: 3 };
export const FileType = { Unknown: 0, File: 1, Directory: 2 };
export const ViewColumn = { Active: -1, One: 1 };
export const ProgressLocation = { Notification: 15 };
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };

const documentChanged = new EventEmitter<{ document: Document }>();
const configurationChanged = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();
const nothing = () => new Disposable(() => undefined);

/** What VS Code does after a document's text or its unsaved mark has changed. */
export function documentHasChanged(document: Document): void {
  documentChanged.fire({ document });
}

/** Sets `mc.<key>`, as the user editing the settings. */
export function changeSetting(key: string, value: unknown): void {
  stub.config[key] = value;
  const changed = `mc.${key}`;
  configurationChanged.fire({ affectsConfiguration: (section) => changed === section || changed.startsWith(`${section}.`) });
}

export const workspace = {
  get textDocuments() { return stub.documents; },
  registerFileSystemProvider: nothing,
  onDidChangeTextDocument: documentChanged.event,
  onDidChangeConfiguration: configurationChanged.event,
  getConfiguration: () => ({
    get: (key: string) => stub.config[key],
    inspect: () => undefined,
    update: async (key: string, value: unknown) => { stub.config[key] = value; },
  }),
};

export const commands = {
  executeCommand: async (...args: unknown[]) => { stub.commands.push(args); },
};

export const window = {
  showWarningMessage: async (text: string, ...rest: unknown[]) => {
    const warning = { text, choices: rest.filter((item): item is string => typeof item === 'string') };
    stub.warnings.push(warning);
    return stub.answer(warning);
  },
  showInformationMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  createWebviewPanel: () => {
    const disposed = new EventEmitter<void>();
    stub.closePanel = () => disposed.fire();
    return {
      active: true,
      visible: true,
      reveal: () => undefined,
      dispose: () => disposed.fire(),
      onDidDispose: disposed.event,
      onDidChangeViewState: nothing,
      webview: {
        html: '',
        cspSource: 'test',
        asWebviewUri: (uri: Uri) => uri,
        postMessage: async (message: { type: string }) => { stub.posted.push(message); return true; },
        onDidReceiveMessage: (listener: (message: unknown) => void) => {
          stub.receive = listener;
          return nothing();
        },
      },
    };
  },
};
