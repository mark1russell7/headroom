/**
 * The small heap of the read-only daemon (H341). V8 keeps up to 16 MB in each half of its space for new objects, and the
 * start of the daemon fills that space one time. The read-only daemon makes few objects, so 1 MB is sufficient for it.
 *
 * V8 reads the size only at the start of the process. So the entry replaces the process one time by the same program with
 * the option. The process ID, the environment and the open output stay, so a service manager sees one process.
 */

/** The option of Node for the space of the new objects, in MB. */
export const SMALL_HEAP_OPTION = "--max-semi-space-size=1";

/** The parts of the process that `withSmallHeap()` reads. A test gives its own. */
export interface HeapProcess {
  readonly platform: string;
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly execve?: ((file: string, args: readonly string[], env: NodeJS.ProcessEnv) => unknown) | undefined;
}

/** The start of each form of the option. A start that already has a size keeps it. */
const HEAP_OPTION = /(?:^|\s)--max[-_]semi[-_]space[-_]size/;

/**
 * This function replaces the process by the same program with the small heap. It returns only when it replaces nothing: on
 * Windows, which cannot replace a process, and in a process that already has the option.
 */
export function withSmallHeap(self: HeapProcess = process): void {
  if (self.platform === "win32" || self.execve === undefined) return;
  if ([...self.execArgv, self.env["NODE_OPTIONS"] ?? ""].some((each) => HEAP_OPTION.test(each))) return;
  self.execve(self.execPath, [self.execPath, ...self.execArgv, SMALL_HEAP_OPTION, ...self.argv.slice(1)], self.env);
}
