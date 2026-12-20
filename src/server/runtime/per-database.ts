/**
 * State that belongs to one database: one Durable Object, or one test app.
 *
 * Cloudflare can run several Durable Objects of one class in the same isolate, and they share its
 * module globals (https://developers.cloudflare.com/durable-objects/reference/in-memory-state/). A
 * module variable that holds something of one business (its storage, a cached report, a request in
 * flight) would then be seen by another business's object. So in src/server such state is kept per
 * database handle instead: `perDatabase(init)` gives a function that returns the state of the given
 * `db` (or `sqlite`), made by `init` on first use and dropped with the handle.
 *
 * Each Durable Object opens its database once (database-do.ts start()), and every op, alarm step and
 * transaction gets that same handle, so the handle stands for the object. `module-state.test.ts`
 * fails when module-level mutable state is added in src/server without being on its allowlist.
 */
export function perDatabase<T>(init: () => T): (db: object) => T {
  const states = new WeakMap<object, T>();
  return (db) => {
    let state = states.get(db);
    if (state === undefined) {
      state = init();
      states.set(db, state);
    }
    return state;
  };
}
