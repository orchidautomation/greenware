import { AsyncLocalStorage } from "node:async_hooks";

/**
 * How far a long reading of Clay is. Whoever starts one listens (`listenToReads`); `clayxReads` counts what it sends and
 * gets back, so a command that reads through it needs nothing more than a name for what it is reading (`readingPart`).
 * Nothing is told when nobody listens.
 */
export interface ReadingListener {
  /** Something is being read, in a person's words. The answer is called when it is done. */
  part(title: string): () => void;
  /** So many more reads will go out. */
  asked(reads: number): void;
  /** One of them is back, or given up on. */
  back(): void;
}

const listening = new AsyncLocalStorage<ReadingListener>();

export const listenToReads = <T>(listener: ReadingListener, run: () => Promise<T>): Promise<T> => listening.run(listener, run);
export const readingPart = (title: string): (() => void) => listening.getStore()?.part(title) ?? (() => {});
export const readsAsked = (reads: number): void => listening.getStore()?.asked(reads);
export const readBack = (): void => listening.getStore()?.back();
