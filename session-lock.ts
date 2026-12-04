import { randomUUID } from "node:crypto";
import { link, readFile, stat, unlink, writeFile } from "node:fs/promises";

const errorCode = (error: unknown) => typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
const STALE_CLAIM_MS = 60_000;

// This file installs standalone with its package, so no shared module can hold it: pi-orchestrator, pi-swarm,
// pi-teamwork and pi-schedule carry byte-identical copies, and each package's sync.test.ts fails when they drift.

/** Creates `lockPath` atomically with this process's pid, first removing a lock whose process is gone. Returns its inode. */
export async function acquireLock(lockPath: string): Promise<number | undefined> {
  const staged = `${lockPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(staged, String(process.pid), { mode: 0o600, flag: "wx" });
  const ino = (await stat(staged).catch(() => undefined))?.ino;
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await link(staged, lockPath); return ino; }
      catch (error: unknown) { if (errorCode(error) !== "EEXIST") throw error; }
      const contents = await readFile(lockPath, "utf8").catch((error: unknown) => { if (errorCode(error) === "ENOENT") return undefined; throw error; });
      if (contents === undefined) continue;
      if (!/^\d+$/.test(contents)) throw new Error("Durable runtime lock is incomplete; refusing to remove it");
      const pid = Number(contents);
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Durable runtime lock has an invalid process ID");
      let alive = true;
      try { process.kill(pid, 0); } catch (check: unknown) { if (errorCode(check) === "ESRCH") alive = false; else if (errorCode(check) !== "EPERM") throw check; }
      if (alive) throw new Error(`Durable runtime already open for this Pi session (pid ${pid}); if that process is not Pi, remove ${lockPath}`);
      // Its process is gone. Removing the lock by path could remove one another reclaimer wrote since it was read, so one
      // reclaimer claims it first: a hard link named after the dead pid, which exists once. The claim holds the lock file
      // it linked, so reading it confirms that file is the dead one; the lock goes before the claim, so a late reclaimer's
      // link finds no lock or a live one.
      const claim = `${lockPath}.${pid}`;
      try { await link(lockPath, claim); }
      catch (error: unknown) {
        if (errorCode(error) === "ENOENT") continue;
        if (errorCode(error) === "EEXIST") {
          const claimInfo = await stat(claim).catch(() => undefined);
          if (claimInfo && Date.now() - claimInfo.mtimeMs >= STALE_CLAIM_MS) {
            await unlink(claim).catch((unlinkErr: unknown) => { if (errorCode(unlinkErr) !== "ENOENT") throw unlinkErr; });
            continue;
          }
          throw new Error(`Durable runtime lock of exited pid ${pid} is being reclaimed; if no Pi opens this session, remove ${claim}`);
        }
        throw error;
      }
      try {
        if (await readFile(claim, "utf8") === contents) await unlink(lockPath).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
      } finally {
        await unlink(claim).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
      }
    }
    throw new Error("Durable runtime lock keeps changing; try again");
  } finally {
    await unlink(staged).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
  }
}

/** Acquires `lockPath` with this process's id; the release removes it only while it still names this process. */
export async function acquireSessionLock(lockPath: string): Promise<() => Promise<void>> {
  const ino = await acquireLock(lockPath);
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // Only the file this acquisition created: after a release the same pid may own a newer lock.
    if (ino === undefined || (await stat(lockPath).catch(() => undefined))?.ino !== ino) return;
    const owner = Number(await readFile(lockPath, "utf8").catch(() => ""));
    if (owner === process.pid) await unlink(lockPath).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
  };
}
