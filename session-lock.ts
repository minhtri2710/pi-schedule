import { closeSync, openSync, writeSync } from "node:fs";
import { link, readFile, unlink } from "node:fs/promises";

// This file installs standalone with its package, so no shared module can hold it: pi-orchestrator, pi-swarm,
// pi-teamwork and pi-schedule carry byte-identical copies, and each package's sync.test.ts fails when they drift.

/** Creates `lockPath` exclusively, first removing a lock whose process is gone; returns the open lock file. */
export async function acquireLock(lockPath: string): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return openSync(lockPath, "wx", 0o600); }
    catch (error: any) { if (error.code !== "EEXIST") throw error; }
    const contents = await readFile(lockPath, "utf8").catch((error: any) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (contents === undefined) continue;
    if (!/^\d+$/.test(contents)) throw new Error("Durable runtime lock is incomplete; refusing to remove it");
    const pid = Number(contents);
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Durable runtime lock has an invalid process ID");
    let alive = true;
    try { process.kill(pid, 0); } catch (check: any) { if (check.code === "ESRCH") alive = false; else if (check.code !== "EPERM") throw check; }
    if (alive) throw new Error(`Durable runtime already open for this Pi session (pid ${pid})`);
    // Its process is gone. Removing the lock by path could remove one another reclaimer wrote since it was read, so one
    // reclaimer claims it first: a hard link named after the dead pid, which exists once. The claim holds the lock file
    // it linked, so reading it confirms that file is the dead one; the lock goes before the claim, so a late reclaimer's
    // link finds no lock or a live one.
    const claim = `${lockPath}.${pid}`;
    try { await link(lockPath, claim); }
    catch (error: any) {
      if (error.code === "ENOENT") continue;
      if (error.code === "EEXIST") throw new Error(`Durable runtime lock of exited pid ${pid} is being reclaimed; if no Pi opens this session, remove ${claim}`);
      throw error;
    }
    if (await readFile(claim, "utf8") === contents) await unlink(lockPath);
    await unlink(claim);
  }
  throw new Error("Durable runtime lock keeps changing; try again");
}

/** Acquires `lockPath` and writes this process's id into it; the release removes it only while it still names this process. */
export async function acquireSessionLock(lockPath: string): Promise<() => Promise<void>> {
  const lock = await acquireLock(lockPath);
  try { writeSync(lock, String(process.pid)); }
  catch (error) { closeSync(lock); await unlink(lockPath); throw error; }
  closeSync(lock);
  return async () => {
    const owner = Number(await readFile(lockPath, "utf8").catch(() => ""));
    if (owner === process.pid) await unlink(lockPath).catch((error: any) => { if (error.code !== "ENOENT") throw error; });
  };
}
