/**
 * A question asked until it is answered yes, and never again after: the
 * answer is kept in a store that outlives the session — VS Code's
 * `globalState` — and a no, or a dialog closed, means it is asked the next
 * time too.
 *
 * Asked at most once at a time: when both panes open on the same world at
 * once, as they can when the panel starts, they wait for the one question
 * rather than each putting up its own. Free of `vscode`, so it can be tested.
 */
export interface AnswerStore {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

export class AskOnce {
  private asking: Promise<boolean> | undefined;

  constructor(
    private readonly store: AnswerStore,
    private readonly key: string,
    /** Puts the question; true for yes. */
    private readonly ask: () => Thenable<boolean>,
  ) {}

  /** Whether it has been answered yes — now or before. */
  async accepted(): Promise<boolean> {
    if (this.store.get(this.key) === true) return true;
    this.asking ??= (async () => {
      try {
        const yes = await this.ask();
        if (yes) await this.store.update(this.key, true);
        return yes;
      } finally {
        this.asking = undefined;
      }
    })();
    return this.asking;
  }
}
