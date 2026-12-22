import { renameSync, writeFileSync } from "node:fs";

/** Replace state atomically, allowing for Windows scanners holding the file briefly. */
export function writeAtomic(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  for (let tries = 0; ; tries++) {
    try { renameSync(temp, file); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (tries >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (tries + 1));
    }
  }
}
