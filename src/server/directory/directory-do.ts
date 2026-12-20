/**
 * The directory Durable Object (#290): one per install (`idFromName("directory")`), holding sign-in
 * identity and the businesses people belong to (./service.ts). Business Durable Objects reach it
 * through `invoke` (./identity.ts); the Worker never calls it directly.
 */
import { DurableObject } from "cloudflare:workers";
import { exports } from "cloudflare:workers";
import { createWorkerSqliteDatabase } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import type { WorkerEnv } from "../runtime/env";
import { DIRECTORY_DO_NAME } from "./identity";
import { migrateDirectory } from "./schema";
import { directoryClient, DirectoryService, invokeDirectory } from "./service";
import type { DirectoryClient, DirectoryMethod } from "./service";

/** Expired sessions, links and counters are pruned this often (and at start-up). */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

export class FreshbosDirectoryDO extends DurableObject<WorkerEnv> {
  private service!: DirectoryService;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const database = createWorkerSqliteDatabase(this.ctx.storage);
      migrateDirectory(database.sqlite);
      this.service = new DirectoryService({ db: database.db, sqlite: database.sqlite });
      try {
        this.service.prune();
      } catch (err) {
        console.warn(`[${APP_NAME}] Directory: pruning failed`, err);
      }
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
    });
  }

  /** Workers RPC: one directory method (DIRECTORY_METHODS) with its arguments. */
  async invoke(method: DirectoryMethod, args: unknown[]): Promise<unknown> {
    return invokeDirectory(this.service, method, args);
  }

  async alarm(): Promise<void> {
    this.service.prune();
    await this.ctx.storage.setAlarm(Date.now() + PRUNE_EVERY_MS);
  }
}

/** The directory, for a business Durable Object (Workers RPC). */
export function directoryStub(): DirectoryClient {
  const namespace = (exports as unknown as { FreshbosDirectoryDO: DurableObjectNamespace })
    .FreshbosDirectoryDO;
  const stub = namespace.get(namespace.idFromName(DIRECTORY_DO_NAME)) as unknown as {
    invoke(method: DirectoryMethod, args: unknown[]): Promise<unknown>;
  };
  return directoryClient((method, args) => stub.invoke(method, args));
}
