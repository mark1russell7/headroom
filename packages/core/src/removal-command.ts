/**
 * The command line of `git worktree remove`. The reader thread of the start trace (`trace-reader.ts`) reads it for each new
 * git process, so this file imports no module of the engine.
 */

import { imageName } from "./start-pairs.ts";

/** One parent of a process: its ID, its program and its command line, when the reader could read them. */
export interface ChainLink {
  readonly pid: number;
  readonly name: string | null;
  readonly command: string | null;
}

/** The start of one `git worktree remove`, as the reader of the trace saw it. */
export interface RemovalStart {
  /** The time when the reader got the start, in ms since the Unix epoch. */
  readonly at: number;
  readonly pid: number;
  readonly command: string;
  /** The working folder of git, or `null` when the reader could not read it. */
  readonly folder: string | null;
  /** The parents of git, the nearest first. */
  readonly chain: readonly ChainLink[];
}

/** The folders of the command line of a removal. */
export interface RemovalArguments {
  /** The values of `-C`, in their order. Each one is relative to the one before. */
  readonly folders: readonly string[];
  /** The tree, as the command line gives it. */
  readonly path: string;
}

/** The options of git with their value in the next word. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source", "--super-prefix"]);

/**
 * This function splits a command line of Windows into its words, with the rules of the C runtime. A backslash is a usual
 * character, except before a quote.
 */
export function windowsWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let open = false;
  let quoted = false;
  for (let at = 0; at < command.length; at++) {
    const char = command[at] as string;
    if (char === "\\") {
      let end = at;
      while (command[end] === "\\") end++;
      const count = end - at;
      const beforeQuote = command[end] === '"';
      word += "\\".repeat(beforeQuote ? Math.floor(count / 2) : count);
      if (beforeQuote && count % 2 === 1) {
        word += '"';
        end++;
      }
      open = true;
      at = end - 1;
    } else if (char === '"') {
      quoted = !quoted;
      open = true;
    } else if (!quoted && (char === " " || char === "\t")) {
      if (open) words.push(word);
      word = "";
      open = false;
    } else {
      word += char;
      open = true;
    }
  }
  if (open) words.push(word);
  return words;
}

/** This function gives the folders of a `git worktree remove`, or `null` for each other command line. */
export function removalArguments(command: string | null): RemovalArguments | null {
  // Most git commands stop here, so the reader does not split them.
  if (command === null || !/\bworktree\b.*\bremove\b/s.test(command)) return null;
  const words = windowsWords(command);
  if (imageName(words[0] ?? "")?.replace(/\.exe$/, "") !== "git") return null;
  const folders: string[] = [];
  let at = 1;
  for (; at < words.length; at++) {
    const word = words[at] as string;
    if (word === "-C") folders.push(words[++at] ?? "");
    else if (VALUE_OPTIONS.has(word)) at++;
    else if (!word.startsWith("-")) break;
  }
  if (words[at] !== "worktree" || words[at + 1] !== "remove") return null;
  const rest = words.slice(at + 2);
  const end = rest.indexOf("--");
  const path = end >= 0 ? rest[end + 1] : rest.find((word) => !word.startsWith("-"));
  return path === undefined || path === "" ? null : { folders, path };
}
