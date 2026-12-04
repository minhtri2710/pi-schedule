import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireSessionLock } from "./session-lock.ts";

// This file installs standalone with its package, so no shared module can hold it: pi-orchestrator, pi-swarm,
// pi-teamwork and pi-schedule carry byte-identical copies, and each package's sync.test.ts fails when they drift.

export type SessionStore = { storage: Storage; releaseLock: () => Promise<void>; path: string; persistent: boolean };

/** The session-scoped store path: SQLite beside the session directory, or a memory key when the session has none. */
export function databasePath(ctx: ExtensionContext, namespace: string) {
  const sessionId = ctx.sessionManager.getSessionId();
  const dir = ctx.sessionManager.getSessionDir();
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  return { sessionId, path: dir ? join(dir, `${namespace}-${hash}.sqlite`) : `memory:${namespace}:${sessionId}`, persistent: Boolean(dir) };
}

/**
 * Opens the session's durable store: an owner-only SQLite file one process at a time may hold (the lock is reclaimed
 * when its process dies), or memory storage when the session has no directory. A failure closes what opened and
 * releases the lock.
 */
export async function openSessionStore(ctx: ExtensionContext, namespace: string): Promise<SessionStore> {
  const { path, persistent } = databasePath(ctx, namespace);
  if (!persistent) return { storage: new MemoryStorage(), releaseLock: async () => {}, path, persistent };
  await mkdir(ctx.sessionManager.getSessionDir(), { recursive: true, mode: 0o700 });
  const releaseLock = await acquireSessionLock(`${path}.lock`);
  let storage: Storage | undefined;
  try {
    const file = await open(path, fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    await file.close();
    await chmod(path, 0o600);
    storage = await openNodeSqliteStorage(path, { busyTimeoutMs: 5000 });
    await chmod(`${path}-wal`, 0o600).catch(() => {});
    await chmod(`${path}-shm`, 0o600).catch(() => {});
  } catch (error) { await storage?.close(BACKGROUND_CONTEXT).catch(() => {}); await releaseLock(); throw error; }
  return { storage, releaseLock, path, persistent };
}
