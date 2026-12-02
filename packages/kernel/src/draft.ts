/**
 * Copy on write for the folds that live as long as a workspace (the chat, team memory, a
 * project's ledger). A reducer writes through a `Draft`: an object is copied the first time
 * the draft writes to it and the copy is written from then on.
 *
 * - One event, one draft: the state that comes back shares everything the event did not
 *   touch with the state that went in, and the state that went in is not changed. A state
 *   handed out earlier stays as it was.
 * - One fold, one draft: each object is copied at most once however many events write to it,
 *   so folding a log costs what the log holds, not that times its length.
 *
 * Nothing an event carries is ever written to: a payload placed in the state is copied
 * before its first change, like anything else the draft did not make.
 */
export class Draft {
  private readonly mine = new WeakSet<object>();

  /** A copy of `o` this draft may write to; `o` itself when the draft made it. */
  own<T extends object>(o: T): T {
    if (this.mine.has(o)) return o;
    const copy = (Array.isArray(o) ? o.slice() : copyRecord(o)) as T;
    this.mine.add(copy);
    return copy;
  }

  /** An object the reducer just made: the draft may write to it without copying it first. */
  fresh<T extends object>(o: T): T {
    this.mine.add(o);
    return o;
  }

  /**
   * The object at `key` of `parent`, writable, and put back in its place. `parent` must be
   * the draft's own already (the root from `own`, or what an earlier `at` returned).
   */
  at<P extends object, K extends keyof P>(parent: P, key: K): Extract<P[K], object> {
    const child = this.own(parent[key] as Extract<P[K], object>);
    parent[key] = child as P[K];
    return child;
  }
}

/**
 * A shallow copy of a plain object, key by key. For the records a fold keeps by id (thousands
 * of keys) this is about twice as fast as a spread, which is what one event costs once the
 * state is large; for a small object the difference is a fraction of a microsecond.
 */
function copyRecord<T extends object>(o: T): T {
  const copy = {} as Record<string, unknown>;
  const from = o as Record<string, unknown>;
  for (const key in from) copy[key] = from[key];
  return copy as T;
}
