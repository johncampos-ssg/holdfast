// One printer connection per machine: a PID lock file shared by the bridge and the direct CLI.
// A lock whose process is gone (crash, Ctrl+C) is taken over at once, so pause is never blocked by a stale lock.
import fs from "node:fs";

/** Take the lock or throw `who` is holding it. Returns a release function. */
export function takeLock(file, who = "Another holdfast program") {
  const mine = String(process.pid);
  try { fs.writeFileSync(file, mine, { flag: "wx" }); }   // atomic: fails if the lock exists
  catch {
    let other = NaN; try { other = Number(fs.readFileSync(file, "utf8").trim()); } catch {}
    // Only a real, positive PID can hold the lock (kill(0) would signal our own group and always "succeed").
    let alive = false;
    if (Number.isInteger(other) && other > 1 && other !== process.pid) { try { process.kill(other, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; } }
    if (alive) throw new Error(`${who} is using the printer (pid ${other}). The printer takes one connection at a time.`);
    fs.rmSync(file, { force: true });
    try { fs.writeFileSync(file, mine, { flag: "wx" }); }   // of two racing takers, one wins
    catch { throw new Error(`${who} took the printer just now. Try again.`); }
  }
  return () => { try { if (fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true }); } catch {} };
}
