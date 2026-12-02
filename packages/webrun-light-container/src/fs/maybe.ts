// Values that are synchronous on one file path and asynchronous on the other. The guest's file
// operations are written once, as generators, and `drive` runs them: synchronously while every
// value they wait on is plain (the copy-in path), or as a promise as soon as one is a promise
// (the per-operation path, where the WASI import suspends through JSPI).

export type Maybe<T> = T | Promise<T>;

export function isPromise<T>(value: unknown): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/** Waits on `value` inside a generator run by `drive`: `const x = yield* wait(fs.stat(p))`. */
export function* wait<T>(value: Maybe<T>): Generator<Maybe<T>, T, unknown> {
  return (yield value) as T;
}

/** Runs a generator to its end, synchronously while it waits on nothing asynchronous. */
export function drive<T>(gen: Generator<unknown, T, unknown>): Maybe<T> {
  const step = (result: IteratorResult<unknown, T>): Maybe<T> => {
    while (!result.done) {
      const value = result.value;
      if (isPromise(value)) {
        return value.then(
          (resolved) => step(gen.next(resolved)),
          (error) => step(gen.throw(error)),
        );
      }
      result = gen.next(value);
    }
    return result.value;
  };
  return step(gen.next());
}
