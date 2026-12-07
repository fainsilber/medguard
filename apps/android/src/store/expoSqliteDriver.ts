import type { SQLiteDatabase } from 'expo-sqlite';
import { SQLITE_TABLE_SCHEMAS, buildCreateStatements } from '@medguard/store/sqlite';
import type { SqlDriver, SqlRunResult } from '@medguard/store/sqlite';

/**
 * The Android half of the `SqlDriver` pair (`packages/store/src/sqlite/betterSqliteDriver.ts` is
 * the other, Node-only half used by tests). All the SQL generation — every `CREATE TABLE`, every
 * query — lives once in `packages/store`; this file is only the thin adapter onto `expo-sqlite`'s
 * async API, so the two platforms cannot drift on what a query means (docs/android-client-plan.md,
 * "Storage and the sync port").
 *
 * Unverified on-device (Sprint A1, see apps/android/README.md "What hasn't been verified"): this
 * sandbox has no Android SDK/emulator/device, so this file has been reviewed against
 * `expo-sqlite`'s installed type declarations but never actually run against real SQLite through
 * the Expo runtime. `SQLiteRunResult`'s `lastInsertRowId`/`changes` fields and
 * `withTransactionAsync`'s rollback-on-throw behavior are taken from the package's own `.d.ts`
 * and doc comments, not confirmed empirically here.
 *
 * `expo-sqlite` opens exactly one native connection per `SQLiteDatabase`, and that connection has
 * no queue of its own: a second `withTransactionAsync` call while one is still open fails outright
 * ("cannot start a transaction within a transaction"), rather than waiting its turn the way a
 * pooled/multi-connection driver would. This module is the single `SqlDriver` behind every
 * `store.transaction()` call app-wide, though — the sync engine draining the outbox, a caregiver's
 * own write, and every `useLiveQuery` re-running its read after `NotifyingStore` announces a write
 * (fire-and-forget, not awaited by whatever write triggered it — see `notifyingStore.ts`) all go
 * through it independently, with no shared awareness of each other. `withTransaction()` below is
 * the one place that can see all of them, so it's the one place that can serialize them: each call
 * is queued onto a private promise chain and only starts once every earlier one has fully settled,
 * so two transactions from unrelated call sites can no longer race for the same connection.
 */
export class ExpoSqliteDriver implements SqlDriver {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly db: SQLiteDatabase) {}

  // Every value flowing through `SqlDriver` is `unknown` by design (see `dexieStore.ts`'s
  // matching note) — every real caller only ever binds strings, numbers or null, but
  // `expo-sqlite`'s `SQLiteBindValue` type has no `unknown` case, so this widening is
  // documented with `as never` rather than papered over with a blanket `any`.
  async run(sql: string, params: readonly unknown[]): Promise<SqlRunResult> {
    const result = await this.db.runAsync(sql, params as never);
    return { changes: result.changes };
  }

  async runReturningId(sql: string, params: readonly unknown[]): Promise<number> {
    const result = await this.db.runAsync(sql, params as never);
    return result.lastInsertRowId;
  }

  async all<T = unknown>(sql: string, params: readonly unknown[]): Promise<T[]> {
    return this.db.getAllAsync<T>(sql, params as never);
  }

  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    // `withTransactionAsync`'s task returns `Promise<void>` — expo-sqlite doesn't thread a
    // result back out, so it's captured through this closure instead. A throw inside `fn` still
    // propagates out of `withTransactionAsync` and rolls the transaction back; nothing here
    // swallows it.
    const run = async (): Promise<T> => {
      let result: T | undefined;
      await this.db.withTransactionAsync(async () => {
        result = await fn();
      });
      return result as T;
    };

    // Chained onto the queue's *settlement*, not its value, so one transaction throwing never
    // wedges every later one behind a permanently-rejected link — this only ever needs the prior
    // slot to be free, not to have succeeded.
    const runAfterQueued = this.queue.then(run, run);
    this.queue = runAfterQueued.then(
      () => undefined,
      () => undefined,
    );
    return runAfterQueued;
  }
}

/** Creates every table and index this store needs. Idempotent — safe to call on every app start. */
export async function createSqliteSchema(db: SQLiteDatabase): Promise<void> {
  for (const schema of SQLITE_TABLE_SCHEMAS) {
    for (const statement of buildCreateStatements(schema)) {
      await db.execAsync(statement);
    }
  }
}

export interface SharedDatabase {
  db: SQLiteDatabase;
  driver: ExpoSqliteDriver;
}

/**
 * Every database this process has opened, kept alive for the life of the process. Never cleared
 * on success: dropping the last reference is exactly what breaks the app (see below).
 */
const sharedDatabases = new Map<string, Promise<SharedDatabase>>();

/**
 * The one way this app opens its database: once per name per process, schema created, handle
 * held forever.
 *
 * Why not just call `openDatabaseAsync` wherever it's needed: on Android, `expo-sqlite` hands
 * every `openDatabaseAsync` of the same file the *same* cached native connection, but each call
 * gets its own JS wrapper — and when any one wrapper is garbage-collected, its native release
 * hook (`NativeDatabase.sharedObjectDidRelease` → `NativeDatabaseBinding.close()` →
 * `HybridData.resetNative()`) destroys that shared connection without checking whether anyone
 * else still uses it, and without marking it closed. Every later call from the surviving wrapper
 * then fails with `NativeDatabase.execAsync has been rejected → java.lang.NullPointerException`,
 * forever, until the process dies. A field device hit exactly this: the headless task
 * (`alarms/headlessTask.ts`, now via `store/openHeadlessRepository.ts`) opened its own wrapper in the app's process, finished, its wrapper
 * was collected, and the app's sync and notification-action drain died with it.
 *
 * Sharing the driver too means the headless drain and the foreground app go through one
 * transaction queue, not two queues racing the same connection.
 *
 * `open` is injected (callers pass `SQLite.openDatabaseAsync`) so this file stays importable from
 * Vitest, which cannot load `expo-sqlite`'s runtime.
 */
export function openSharedDatabase(
  name: string,
  open: (name: string) => Promise<SQLiteDatabase>,
): Promise<SharedDatabase> {
  let pending = sharedDatabases.get(name);
  if (!pending) {
    pending = (async () => {
      const db = await open(name);
      await createSqliteSchema(db);
      return { db, driver: new ExpoSqliteDriver(db) };
    })();
    // A failed open must not be cached, or one transient failure would wedge every later caller.
    pending.catch(() => sharedDatabases.delete(name));
    sharedDatabases.set(name, pending);
  }
  return pending;
}
