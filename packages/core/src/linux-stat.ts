/**
 * The parser of `/proc/<pid>/stat`. The sampler and the reader thread of the start trace use it, so it imports no module.
 */

/** The parent, the name, the processor time and the start of a process, from `/proc/<pid>/stat`. */
export interface StatLine {
  readonly ppid: number;
  readonly name: string;
  /** The processor time of the process in clock ticks: `utime` and `stime`. It is absent in a short line. */
  readonly cpuTicks?: number;
  /** The start of the process, in clock ticks after the start of the computer. It is absent in a short line. */
  readonly startTicks?: number;
}

/** This function reads the parent, the name, the processor time and the start of a process from the text of `/proc/<pid>/stat`. */
export function parseStat(text: string): StatLine | null {
  // The name is in parentheses and can hold spaces, so the fields start after the last ")".
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  if (!Number.isInteger(ppid)) return null;
  const name = text.slice(open + 1, close);
  // The fields 14 and 15 of the line are the user time and the kernel time, and the field 22 is the start. The list starts at the field 3.
  const field = (index: number): number => (fields[index] === undefined ? Number.NaN : Number(fields[index]));
  const cpuTicks = field(11) + field(12);
  const startTicks = field(19);
  return {
    ppid,
    name,
    ...(Number.isFinite(cpuTicks) ? { cpuTicks } : {}),
    ...(Number.isFinite(startTicks) ? { startTicks } : {}),
  };
}

/** This function tells if the text of `/proc/<pid>/stat` is of an ended process: the state `Z` (a zombie) or `X` (dead). */
export function isEnded(text: string): boolean {
  const state = text.slice(text.lastIndexOf(")") + 2).split(" ")[0];
  return state === "Z" || state === "X";
}
