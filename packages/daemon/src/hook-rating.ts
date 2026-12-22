/**
 * The rating of the hook of headroom (H8): the verdict for one command of the Bash or PowerShell tool of Claude Code.
 * The daemon gives it on `POST /hooks/pre-tool-use` (`hook-face.ts`). The plugin calls that route as an HTTP hook, so a
 * tool call starts no process for the hook (H194). This file is the one copy of the rating.
 *
 * - A heavy command (tests, builds, Playwright, container builds and starts, recursive pnpm) that does not run under
 *   `headroom run` goes on only when the memory has room for it.
 * - When the memory is tight, the hook refuses the command and tells the session the form under a
 *   lease: `headroom run --mem auto -- <command>`. The session sends that form, and the permission
 *   rules of the user apply to it as to each command. The hook does not approve a command itself.
 * - When the command is light, the verdict is empty: the command goes on. When the daemon does not answer, Claude Code
 *   lets the tool call go on.
 * - The rating reads the command words of each part of the line, not the text (H55). The text of a quoted string or of
 *   a comment does not count, unless the part is a shell that runs its argument (`bash -c`). A text reader (`grep`,
 *   `cat`, `echo`) is not heavy, whatever its arguments say.
 * - The rating reads the program that a part starts, behind its wrappers and launchers (`timeout`, `npx`, `pnpm exec`).
 *   An argument of a program that starts no other program is text: `gh api`, `rm` and `git log` are light, whatever
 *   their arguments say.
 * - The body of a here-document is text when its program only writes text (`cat > a.md <<'EOF'`, `gh pr create
 *   --body-file -`) and the shell does not run a part of it. A body that a shell reads (`bash <<'EOF'`) stays in the rating.
 * - A `headroom run` waits for its grant in the foreground of a tool call (H208). While a lease waits for memory or for the
 *   start cap, the hook examines the runs with no `--detach`. It refuses them when their waits add up to the timeout of
 *   the call or more. At the
 *   timeout, Claude Code moves the call to the background, and the stop of idle background shells ends the job with no
 *   exit code. The guard reads a run behind a wrapper (`timeout 600 headroom run ...`), and it refuses a run whose
 *   `timeout` wrapper ends before its wait (foreground-guard-gap-1129).
 *
 * The functions are pure: the face gives the status of the engine, and the rating reads no file and no network.
 */

import { parseArgs } from "node:util";
import { elapsedText } from "@headroom/core";
import { parseTime } from "./parse.ts";
import { RUN_OPTIONS, RUN_WAIT_DEFAULT } from "./run-options.ts";

/** The status of the daemon that the rating reads: the free memory and the leases. */
export interface Status {
  readonly free?: { readonly memory?: number };
  readonly leases?: readonly { readonly state: string; readonly reason?: string | null }[];
}

/**
 * The commands that need a lease: the test runners, the builds, the browsers, and the container builds and starts. A
 * container start needs room first (H62): on 2026-11-05, a job started a container that held 3.0 GB. The runners that
 * start under their own name are in `RUNNERS`, because the rating reads them as words, not as text (H221).
 */
export const HEAVY: RegExp[] = [
  /\b(?:pnpm|npm|yarn|bun)\s+(?:-[\w-]+\s+)*(?:run\s+)?(?:test|tests|build|e2e|typecheck|check|coverage)\b/,
  /\b(?:pnpm|npm|yarn)\s+(?:-r|--recursive|-ws|--workspaces)\b/,
  /\bplaywright\s+test\b/,
  /\btsc\s+(?:-b|--build)\b/,
  /\bturbo\s+run\b/,
  /\bnx\s+(?:run-many|affected)\b/,
  // The options before the verb, for example `--context x` or `-f a.yml`, do not hide it. A file `up.yml` is not the verb `up`.
  // An option starts with a word character after its hyphens, so the regex reads each option in one way only: no backtrack grows.
  /\b(?:docker|podman|nerdctl)(?:\s+--?\w[\w-]*(?:[=\s]+(?!-)\S+)?)*\s+(?:build|buildx\s+build|(?:container\s+)?(?:run|start|restart)|compose(?:\s+--?\w[\w-]*(?:[=\s]+(?!-)\S+)?)*\s+(?:up|build|start|run|restart))(?![\w.-])/,
  /\b(?:docker|podman)-compose(?:\s+--?\w[\w-]*(?:[=\s]+(?!-)\S+)?)*\s+(?:up|build|start|run|restart)(?![\w.-])/,
  /\bcargo\s+(?:build|test)\b/,
  /\bgo\s+test\b/,
];

/**
 * The test runners that start under their own name (H221). A word names a runner when its last segment is the runner.
 * Thus `node_modules/.bin/vitest`, `vitest.cmd`, `npx vitest@3.2.4` and `python -m pytest` are heavy. A file of the
 * runner is not the runner: `git show rev:packages/x/vitest.config.ts` is light. On 2026-11-21, the text match of
 * `vitest` made three such commands heavy.
 */
export const RUNNERS: ReadonlySet<string> = new Set(["vitest", "jest", "pytest"]);

/** The ends of a word that are not a part of its name: quotes, brackets, a backquote and the `$(` of a substitution. */
const WORD_ENDS = /^["'`$(]+|["'`)]+$/g;

/**
 * This function gives the runner that a word names, or `null`. It takes the last segment of the word after a folder, a
 * revision (`rev:path`) or an option value (`--runner=jest`). Then it removes a version (`@3.2.4`) and the extension of
 * a program or a script (`.cmd`, `.mjs`).
 */
export function runnerOf(word: string): string | null {
  const name = (word.replace(WORD_ENDS, "").split(/[\\/:=]/).pop() ?? "")
    .replace(/@[^@]*$/, "")
    .replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs)$/i, "")
    .toLowerCase();
  return RUNNERS.has(name) ? name : null;
}

/** This function tells if one of the first `limit` words of a text is a test runner. A runner with `--version` as its next word is light. */
function startsRunner(text: string, limit: number = Number.POSITIVE_INFINITY): boolean {
  const words = text.split(/\s+/);
  return words.some((word, at) => at < limit && runnerOf(word) !== null && words[at + 1] !== "--version");
}

/** A command line with `headroom run` in its text. The rating of a heavy command leaves such a line to the guard of runs. */
const HEADROOM_RUN = /\bheadroom(?:\.cmd)?\s+run\b/;

/** Below this amount free for a lease, in MB, the hook asks for a lease. */
export const TIGHT_MB = 4096;

/** The programs that only read or write text. A part with such a program is not heavy, whatever its arguments say. */
const READERS: ReadonlySet<string> = new Set(["grep", "rg", "sed", "cat", "echo", "head", "tail", "ls", "select-string", "get-content"]);

/** The shells that run their argument as a command, with the option that tells them to do this. */
export const SHELLS: ReadonlyMap<string, RegExp> = new Map([
  ["bash", /^-[A-Za-z]*c$/],
  ["sh", /^-[A-Za-z]*c$/],
  ["powershell", /^-c(?:ommand)?$/i],
  ["pwsh", /^-c(?:ommand)?$/i],
  ["cmd", /^\/c$/i],
]);

/**
 * The shells that read the body of a here-document as commands. A prefix in such a body is a command of the shell. Each
 * other program that reads a body reads it as its own code or data, so a prefix goes in front of that program (H52).
 */
const BODY_SHELLS: ReadonlySet<string> = new Set([...SHELLS.keys(), "zsh", "dash", "ksh", "ash"]);

/** The shell divides a line at these separators. The `&` of a redirection, as in `2>&1`, is not one. */
const SEPARATOR = /&&|\|\||;|\||\r?\n|(?<!>)&(?!>)/g;

/**
 * The start of a part before its program. It can hold brackets, the start of a command substitution (`$(` or a
 * backquote), the words of a shell loop or test, and variables (`CI=1`). Thus a prefix goes after the `$(` of a command
 * substitution (H52).
 */
const LEAD = /^\s*(?:(?:[({!`]|\$\()\s*|(?:if|then|elif|else|while|until|do)\s+|[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/;

/**
 * The programs that only take the body of a here-document as text: the text readers, `tee`, `git` (`commit -F -`) and
 * `gh` (`--body-file -`). A shell or another interpreter runs its body, so its body stays in the rating.
 */
const TEXT_SINKS: ReadonlySet<string> = new Set([...READERS, "tee", "git", "gh"]);

/** The operator of a here-document and its delimiter: `<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"` or `<<\EOF`. */
const HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([A-Za-z0-9_.-]+))/y;

/** The operator of a here-document. Its body starts after the end of the line of the operator. */
interface Heredoc {
  /** The length of the operator with its delimiter. */
  readonly length: number;
  readonly delimiter: string;
  /** The delimiter is quoted (`'EOF'`, `"EOF"`, `\EOF`), so the shell does not expand the body. */
  readonly quoted: boolean;
  /** `<<-`: the shell removes the tabs at the start of each line of the body and of the delimiter line. */
  readonly tabs: boolean;
}

/** A here-document of the current line, with the part that holds its operator. */
interface Waiting {
  readonly heredoc: Heredoc;
  /** The start of the part that holds the operator. */
  readonly from: number;
  /** The program of that part, in lower case. */
  readonly owner: string;
}

/** One part of a command line. `text` has the same length as `raw`, without the text of quoted strings and comments. */
interface Part {
  readonly start: number;
  readonly raw: string;
  readonly text: string;
  /**
   * The start of the part that reads this part as its input, or `null` (H52). A part has an owner when it is in the
   * body of a here-document, and a program other than a shell reads that body.
   */
  readonly owner: number | null;
}

/** The body of a here-document that a program other than a shell reads (H52). `reader` is the start of the part of that program. */
interface Body {
  readonly start: number;
  readonly end: number;
  readonly reader: number;
}

/** This function reads the operator of a here-document at `at`, or gives null. A here-string (`<<<`) is not one. */
function heredocAt(command: string, at: number): Heredoc | null {
  if (command[at] !== "<" || command[at + 1] !== "<" || command[at + 2] === "<" || command[at - 1] === "<") return null;
  HEREDOC.lastIndex = at;
  const operator = HEREDOC.exec(command);
  if (operator === null) return null;
  return {
    length: operator[0].length,
    delimiter: operator[2] ?? operator[3] ?? operator[5] ?? "",
    quoted: operator[2] !== undefined || operator[3] !== undefined || operator[4] === "\\",
    tabs: operator[1] === "-",
  };
}

/**
 * This function finds the closing quote of the string at `open`, or gives -1. A double quoted string can hold an escaped quote.
 * It can also hold a command substitution with a here-document (`"$(cat <<'EOF'` … `EOF` … `)"`). A quote in its body does not
 * close the string. Thus the search goes over the body to the line of its delimiter.
 */
function closingQuote(command: string, open: number): number {
  const quote = command[open];
  let substitution = false;
  const waiting: Heredoc[] = [];
  for (let at = open + 1; at < command.length; at++) {
    if (command[at] === quote) return at;
    if (quote !== '"') continue;
    if (command[at] === "\\") {
      at++;
      continue;
    }
    if (command[at] === "$" && command[at + 1] === "(") substitution = true;
    const heredoc = substitution ? heredocAt(command, at) : null;
    if (heredoc !== null) {
      waiting.push(heredoc);
      at += heredoc.length - 1;
    } else if (command[at] === "\n" && waiting.length > 0) {
      let stop = at + 1;
      for (const each of waiting.splice(0)) {
        const close = bodyEnd(command, stop, each);
        if (close < 0) return -1;
        stop = close + 1;
      }
      // The next step reads the end of the line of the last delimiter.
      at = stop - 2;
    }
  }
  return -1;
}

/** This function gives the start of the part that holds the position `at`. `text` is the line without its quoted strings. */
function partStart(text: string, at: number): number {
  let start = 0;
  for (const match of text.slice(0, at).matchAll(SEPARATOR)) start = (match.index ?? 0) + match[0].length;
  return start;
}

/** This function gives the program of the part from `start` to `end`: its first word after the lead, in lower case. */
function programAt(command: string, text: string, start: number, end: number): string {
  const lead = LEAD.exec(text.slice(start, end))?.[0].length ?? 0;
  const word = /"[^"]*"|'[^']*'|\S+/.exec(command.slice(start + lead, end))?.[0] ?? "";
  return programName(word.replace(/^["']|["']$/g, ""));
}

/**
 * This function tells if each program that gets the output of the part at `from` through a pipe is in `TEXT_SINKS`.
 * `to` is the end of the line. Thus `cat <<'EOF' | tee a.md` passes, and `cat <<'EOF' | bash` does not.
 */
function pipesToText(command: string, text: string, from: number, to: number): boolean {
  const separators = [...text.slice(from, to).matchAll(SEPARATOR)];
  for (const [index, separator] of separators.entries()) {
    if (separator[0] !== "|") return true;
    const start = from + (separator.index ?? 0) + 1;
    const after = separators[index + 1];
    const end = after === undefined ? to : from + (after.index ?? 0);
    if (!TEXT_SINKS.has(programAt(command, text, start, end))) return false;
  }
  return true;
}

/**
 * This function gives the part that reads the body of a here-document (H52). Usually, this is the part of its operator.
 * When that program is one of `TEXT_SINKS`, it is the first program after it in the pipe that is not one of
 * `TEXT_SINKS`. Thus `cat <<'EOF' | node` gives the part of `node`. `to` is the end of the line.
 */
function readerOf(command: string, text: string, waiting: Waiting, to: number): { start: number; program: string } {
  if (!TEXT_SINKS.has(waiting.owner)) return { start: waiting.from, program: waiting.owner };
  const separators = [...text.slice(waiting.from, to).matchAll(SEPARATOR)];
  for (const [index, separator] of separators.entries()) {
    if (separator[0] !== "|") break;
    const start = waiting.from + (separator.index ?? 0) + 1;
    const after = separators[index + 1];
    const end = after === undefined ? to : waiting.from + (after.index ?? 0);
    const program = programAt(command, text, start, end);
    if (!TEXT_SINKS.has(program)) return { start, program };
  }
  return { start: waiting.from, program: waiting.owner };
}

/** This function tells if the position `at` is in an arithmetic expression `((…))` of its part, where `<<` is a shift. */
function inArithmetic(text: string, from: number, at: number): boolean {
  const before = text.slice(from, at);
  return (before.match(/\(\(/g)?.length ?? 0) > (before.match(/\)\)/g)?.length ?? 0);
}

/**
 * This function gives the end of the body of a here-document that starts at `start`: the end of its delimiter line, before
 * the newline. It gives -1 when no line closes the body.
 */
function bodyEnd(command: string, start: number, heredoc: Heredoc): number {
  let line = start;
  while (line <= command.length) {
    const newline = command.indexOf("\n", line);
    const end = newline < 0 ? command.length : newline;
    let text = command.slice(line, end).replace(/\r$/, "");
    if (heredoc.tabs) text = text.replace(/^\t+/, "");
    if (text === heredoc.delimiter) return end;
    if (newline < 0) return -1;
    line = newline + 1;
  }
  return -1;
}

/**
 * This function gives a command line of the same length, without the text of quoted strings and comments. Thus each
 * position stays the same. A quote with no closing quote stays as text, so a heavy command cannot hide behind it.
 * A comment goes too, because an apostrophe in a comment does not start a string.
 *
 * The body of a here-document goes too, with its delimiter line, when the body is only text. These are the conditions:
 * - Its program is one of `TEXT_SINKS`, and a pipe sends its output only to `TEXT_SINKS`.
 * - A line closes it.
 * - The shell does not run a part of it: a quoted delimiter, or no `$(` and no backquote in it.
 *
 * The body then becomes one blank stretch with no newline, so it gives no part of its own. Each other body stays in the
 * rating, as before. When a program other than a shell reads such a body, the body goes into `bodies` (H52).
 */
function withoutText(command: string, bodies: Body[] = []): string {
  let out = "";
  let at = 0;
  let waiting: Waiting[] = [];
  while (at < command.length) {
    const char = command[at] ?? "";
    const next = command[at + 1] ?? "";
    const closing = char === '"' || char === "'" ? closingQuote(command, at) : -1;
    let end = at + 1;
    const heredoc = heredocAt(command, at);
    const from = heredoc === null ? 0 : partStart(out, at);
    if (heredoc !== null && !inArithmetic(out, from, at)) {
      waiting.push({ heredoc, from, owner: programAt(command, out, from, at) });
      end = at + heredoc.length;
      out += command.slice(at, end);
      at = end;
      continue;
    }
    if (char === "\n" && waiting.length > 0) {
      // The bodies start after this newline, one after the other.
      const line = at;
      out += char;
      at = end;
      let blank = true;
      let stop = at;
      const spans: [number, number][] = [];
      for (const each of waiting) {
        const close = bodyEnd(command, stop, each.heredoc);
        const body = close < 0 ? "" : command.slice(stop, close);
        const text = TEXT_SINKS.has(each.owner) && pipesToText(command, out, each.from, line);
        if (close < 0 || !text || (!each.heredoc.quoted && /\$\(|`/.test(body))) {
          blank = false;
          break;
        }
        spans.push([stop, close]);
        stop = close + 1;
      }
      if (!blank) {
        // The body stays in the rating. A program other than a shell reads it as its own code or data (H52).
        let start = at;
        for (const each of waiting) {
          const close = bodyEnd(command, start, each.heredoc);
          if (close < 0) break;
          const reader = readerOf(command, out, each, line);
          if (!BODY_SHELLS.has(reader.program) && !TEXT_SINKS.has(reader.program)) bodies.push({ start, end: close, reader: reader.start });
          start = close + 1;
        }
      }
      waiting = [];
      if (blank) {
        for (const [index, [from, to]] of spans.entries()) {
          out += " ".repeat(to - from);
          // The newline between two bodies stays blank too, so the bodies give no part.
          if (index < spans.length - 1) out += " ";
        }
        at = spans.at(-1)?.[1] ?? at;
      }
      continue;
    }
    if (char === "#" && /^\s?$/.test(command[at - 1] ?? "")) {
      const newline = command.indexOf("\n", at);
      end = newline < 0 ? command.length : newline;
      out += " ".repeat(end - at);
    } else if (char === "\\" && (next === "\n" || next === "\r")) {
      // A line that continues on the next line stays one part.
      end = at + (next === "\r" ? 3 : 2);
      out += " ".repeat(end - at);
    } else if (char === "\\" && (next === '"' || next === "'")) {
      end = at + 2;
      out += "__";
    } else if (closing > at) {
      end = closing + 1;
      out += `${char}${"_".repeat(end - at - 2)}${char}`;
    } else {
      out += char;
    }
    at = end;
  }
  return out;
}

/** This function divides a command line into its parts. A separator in a quoted string does not divide the line. */
function partsOf(command: string): Part[] {
  const bodies: Body[] = [];
  const text = withoutText(command, bodies);
  const bodyAt = (at: number): Body | undefined => bodies.find((body) => at >= body.start && at < body.end);
  // A body can be in the body of another program. The owner is the outer program, so a prefix goes outside each body.
  const ownerOf = (at: number): number | null => {
    let owner: number | null = null;
    for (let body = bodyAt(at); body !== undefined; body = bodyAt(body.reader)) owner = body.reader;
    return owner;
  };
  const parts: Part[] = [];
  let start = 0;
  for (const match of [...text.matchAll(SEPARATOR), null]) {
    const end = match ? (match.index ?? 0) : command.length;
    parts.push({ start, raw: command.slice(start, end), text: text.slice(start, end), owner: ownerOf(start) });
    if (match) start = end + match[0].length;
  }
  return parts;
}

/** This function gives the length of the start of a part before its program. */
function leadOf(part: Part): number {
  return LEAD.exec(part.text)?.[0].length ?? 0;
}

/** This function gives the words of a part after its start. A quoted word is one word, without its quotes. */
function wordsOf(part: Part): string[] {
  return [...part.raw.slice(leadOf(part)).matchAll(/"[^"]*"|'[^']*'|\S+/g)].map((match) => match[0].replace(/^["']|["']$/g, ""));
}

/** This function gives the name of a program from its path, in lower case, without the folder and the extension. */
function programName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

/** This function tells if the words start a text reader: a program of `READERS`, or `git grep`, also with options of git before `grep`. */
function readsText(words: readonly string[]): boolean {
  const program = programName(words[0] ?? "");
  if (READERS.has(program)) return true;
  if (program !== "git") return false;
  for (let at = 1; at < words.length; at++) {
    const word = words[at] ?? "";
    if (word === "-C" || word === "-c") at++;
    else if (!word.startsWith("-")) return word === "grep";
  }
  return false;
}

/** The programs that the patterns of `HEAVY` name. A part that starts one of them is heavy when a pattern matches. */
const BUILDERS: ReadonlySet<string> = new Set([
  "pnpm", "npm", "yarn", "bun", "playwright", "tsc", "turbo", "nx", "docker", "podman", "nerdctl", "docker-compose", "podman-compose", "cargo", "go",
]);

/** The programs that start the program of one of their words. The rating then reads each word as a program. */
const LAUNCHERS: ReadonlySet<string> = new Set([
  "npx", "pnpx", "bunx", "pnpm", "npm", "yarn", "bun", "corepack", "uv", "uvx", "poetry", "pipenv", "hatch", "tox", "sudo", "doas", "cross-env",
  "cross-env-shell", "dotenv", "c8", "nyc", "tsx", "ts-node", "deno", "xvfb-run", "winpty", "start", "start-process", "taskset", "ionice", "chrt",
  "setsid", "parallel", "watch", "eval", "builtin", "strace", "perf", "measure-command",
]);

/** The interpreters that start a script: the first word that is not an option, or the module after `-m`. */
const INTERPRETERS = /^(?:node|python(?:\d+(?:\.\d+)?)?|py)$/;

/** The options of the interpreters that take a value as the next word. */
const INTERPRETER_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "-C", "--conditions", "-X", "-W"]);

/** The verbs of a package manager that take the names of packages. A package with the name of a runner starts nothing. */
const PACKAGE_VERBS: ReadonlySet<string> = new Set([
  "add", "install", "i", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "why", "explain", "view", "info", "show", "list", "ls", "ll", "outdated",
  "link", "unlink", "publish", "pack", "config", "search", "store", "audit", "patch", "dedupe", "import", "fetch", "licenses", "docs", "repo", "deprecate", "dist-tag",
]);

/** The options of `xargs` that take a value as the next word. */
const XARGS_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-n", "-P", "-I", "-L", "-d", "-s", "-a", "-E", "--max-args", "--max-procs", "--delimiter"]);

/** One word of a part: `raw` has no quotes around it, and `text` is the same word without the text of a quoted string. */
interface Word {
  readonly raw: string;
  readonly text: string;
}

/** This function gives the words of a part after its start, without the words of a comment. */
function pairedWords(part: Part): Word[] {
  const from = leadOf(part);
  return [...part.raw.slice(from).matchAll(/"[^"]*"|'[^']*'|\S+/g)]
    .map((match) => {
      const at = from + (match.index ?? 0);
      return { raw: match[0].replace(/^["']|["']$/g, ""), text: part.text.slice(at, at + match[0].length) };
    })
    .filter((word) => word.text.trim() !== "");
}

/** This function gives the index of the first word at or after `at` that is not an option, with the options that take a value. */
function skipOptions(words: readonly Word[], at: number, valued: ReadonlySet<string>): number {
  while (at < words.length && (words[at]?.raw ?? "").startsWith("-")) at += valued.has(words[at]?.raw ?? "") ? 2 : 1;
  return at;
}

/** This function tells if the program that the words start is heavy. It goes through the wrappers and the launchers. */
function startsHeavy(all: readonly Word[]): boolean {
  const words = all.slice(skipWrappers(all.map((word) => word.raw)).at);
  const first = words[0];
  if (first === undefined) return false;
  if (runnerOf(first.raw) !== null) return words[1]?.raw !== "--version";
  const raw = words.map((word) => word.raw);
  if (readsText(raw)) return false;
  const program = programName(first.raw.replace(WORD_ENDS, ""));
  const option = SHELLS.get(program);
  if (option !== undefined) {
    const at = raw.findIndex((word, index) => index > 0 && option.test(word));
    return at > 0 && isHeavy(raw.slice(at + 1).join(" "));
  }
  if (program === "xargs") return startsHeavy(words.slice(skipOptions(words, 1, XARGS_VALUE_OPTIONS)));
  if (program === "find") {
    const at = raw.findIndex((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word));
    return at > 0 && startsHeavy(words.slice(at + 1));
  }
  if (program === "git") {
    const at = raw.findIndex((word, index) => (word === "run" && raw[index - 1] === "bisect") || (word === "foreach" && raw[index - 1] === "submodule"));
    return at > 0 && startsHeavy(words.slice(at + 1));
  }
  if (INTERPRETERS.test(program)) {
    const module = raw.indexOf("-m");
    const at = module > 0 ? module + 1 : skipOptions(words, 1, INTERPRETER_VALUE_OPTIONS);
    return startsRunner(raw.slice(at, at + 2).join(" "), 1);
  }
  const text = words.map((word) => word.text).join(" ");
  const launches = LAUNCHERS.has(program);
  if ((launches || BUILDERS.has(program)) && HEAVY.some((pattern) => pattern.test(text))) return true;
  if (program === "docker" || program === "podman" || program === "nerdctl") return raw.includes("exec") && startsRunner(text);
  if (!launches) return false;
  // `pnpm add vitest` and `npm view vitest` name a package. They start no test.
  if (BUILDERS.has(program) && raw.slice(1).some((word, index, rest) => PACKAGE_VERBS.has(word) && rest.slice(0, index).every((before) => before.startsWith("-")))) return false;
  return startsRunner(text);
}

/** This function rates one part of a line. */
function isHeavyPart(part: Part): boolean {
  // A part with no command text (a comment, or the body of a here-document of text) runs nothing.
  if (part.text.trim() === "") return false;
  const words = pairedWords(part);
  if (readsText(words.map((word) => word.raw))) return false;
  // The body of a here-document that is code of another program has no program of its own, so its text counts.
  if (part.owner !== null) return HEAVY.some((pattern) => pattern.test(part.text)) || startsRunner(part.text);
  if (startsHeavy(words)) return true;
  // A command substitution starts a program of its own, also as an argument: `rm $(pnpm test)`.
  return [...part.text.matchAll(/[$<]\(|`/g)].some((match) => {
    const at = (match.index ?? 0) + match[0].length;
    return startsHeavy(pairedWords({ ...part, raw: part.raw.slice(at), text: part.text.slice(at) }));
  });
}

/**
 * This function gives the words of each part of a line that runs a program (H203). A comment and the body of a here-document
 * of text are not parts. A quoted string is one word, without its quotes.
 */
export function commandWords(command: string): string[][] {
  return partsOf(command)
    .filter((part) => part.text.trim() !== "")
    .map(wordsOf);
}

/** This function tells if a command line has a heavy part. */
export function isHeavy(command: string): boolean {
  return partsOf(command).some(isHeavyPart);
}

/**
 * This function puts `headroom run --mem auto --` in front of the heavy part of a command line. It uses the rating of
 * `isHeavy`, so the prefix does not go in front of a `grep`. The prefix goes at the start of the heavy part, after its
 * variables (`CI=1 pnpm test`). Thus `cd app && pnpm test` gives `cd app && headroom run --mem auto -- pnpm test`.
 *
 * The prefix does not go in the body of a here-document that a program other than a shell reads (H52). There, the body
 * is code or data of that program, so the prefix goes in front of that program: `node - <<'JS'` gives
 * `headroom run --mem auto -- node - <<'JS'`. In the body of a shell, the heavy part is a command, so the prefix goes there.
 */
export function leased(command: string): string {
  const parts = partsOf(command);
  const heavy = parts.find(isHeavyPart);
  if (heavy === undefined) return `headroom run --mem auto -- ${command}`;
  const target = heavy.owner === null ? heavy : (parts.find((part) => part.start === heavy.owner) ?? heavy);
  const at = target.start + leadOf(target);
  return `${command.slice(0, at)}headroom run --mem auto -- ${command.slice(at)}`;
}

/** This function makes the decision for one command. It gives the reason to refuse the command, or `null` to let it go on. */
export function decide(command: string, status: Status | null): string | null {
  if (!command || HEADROOM_RUN.test(command)) return null;
  if (!isHeavy(command)) return null;
  if (!status) return null;
  const free = Math.max(0, Math.round(status.free?.memory ?? 0));
  const waiting = waitingForMemory(status);
  if (free >= TIGHT_MB && waiting === 0) return null;
  const why = waiting > 0 ? `${waiting} job${waiting === 1 ? "" : "s"} already wait for memory` : `only ${free} MB is free for a lease`;
  return (
    `headroom: this is a heavy command, and ${why}. Run it under a lease, so it waits for room and does not push ` +
    `other sessions out of memory. Send it again as: ${leased(command)}`
  );
}

/**
 * This function counts the leases that wait for memory. A lease that waits for a slot, for example the browser, does not
 * stop other jobs, so it does not count.
 */
function waitingForMemory(status: Status): number {
  return (status.leases ?? []).filter((lease) => lease.state === "waiting" && /^waits for memory\b/.test(lease.reason ?? "")).length;
}

/**
 * This function counts the leases that wait for memory or for the start cap (foreground-guard-gap-1129). A new run waits
 * behind both queues. A lease that waits for a slot, for example the browser, does not stop other jobs, so it does not count.
 */
function waitingForRoom(status: Status): number {
  return (status.leases ?? []).filter((lease) => lease.state === "waiting" && /^waits for (?:memory|the start cap)\b/.test(lease.reason ?? "")).length;
}

/** The timeout of a call of the Bash or PowerShell tool of Claude Code when the call gives none, in ms. */
export const CALL_TIMEOUT_DEFAULT_MS = 120_000;

/** The longest timeout of a call of the Bash or PowerShell tool of Claude Code, in ms. */
export const CALL_TIMEOUT_MAX_MS = 600_000;

/** The limits of one tool call that the guard of foreground runs reads (H208). */
export interface ToolCall {
  /** The timeout of the call, in ms. At this time, Claude Code moves the call to the background. */
  readonly timeoutMs: number;
  /** This value is true when the call starts in the background (`run_in_background`). */
  readonly background: boolean;
}

/**
 * This function reads the limits of a tool call from its input: `timeout` and `run_in_background`. A timeout that is not a
 * positive number gives the default, and a timeout above the largest value gives the largest value.
 */
export function toolCallOf(input: { readonly timeout?: unknown; readonly run_in_background?: unknown } | null | undefined): ToolCall {
  const timeout = input?.timeout;
  const valid = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0;
  return { timeoutMs: valid ? Math.min(timeout, CALL_TIMEOUT_MAX_MS) : CALL_TIMEOUT_DEFAULT_MS, background: input?.run_in_background === true };
}

/** One `headroom run` of a command line, with its options before `--` (H208). */
export interface RunPart {
  /** This value is true when the run returns at once and the job continues as a detached process (`--detach`). */
  readonly detach: boolean;
  /** The longest wait of the run for its grant, in ms (`--wait`, 30 minutes by default). */
  readonly waitMs: number;
  /** The name of the job (`--job`), or `null`. */
  readonly job: string | null;
  /** The time limit of a `timeout N` wrapper in front of the run, in ms, or `null` (foreground-guard-gap-1129). */
  readonly limitMs: number | null;
  /** The words of the command that the run starts. The key of the job comes from them (H209). */
  readonly words: readonly string[];
}

/** The run time that past runs give for one `headroom run` (H209). */
export interface RunTime {
  /** The 90th percentile of the run times of the past runs, in ms. */
  readonly ms: number;
  /** The count of the past runs. */
  readonly runs: number;
}

/** A function that gives the expected run time of a run of a command line (H209). It gives `null` with no past run of the job or its key. */
export type RunTimeRead = (run: RunPart, command: string) => RunTime | null;

/** The programs that run the rest of their words as a command: `timeout 600 headroom run ...` (foreground-guard-gap-1129). */
const WRAPPERS: ReadonlySet<string> = new Set(["timeout", "env", "nice", "nohup", "command", "exec", "time", "stdbuf"]);

/** The options of a wrapper that take a value as the next word: `timeout -s KILL 60`, `nice -n 5`, `env -u NAME`. */
const WRAPPER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
]);

/** A duration of the `timeout` program: a number with an optional unit s, m, h or d (seconds by default). */
const TIMEOUT_DURATION = /^(\d+(?:\.\d+)?)([smhd]?)$/;
const TIMEOUT_UNIT_MS: Readonly<Record<string, number>> = { "": 1000, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * This function skips the wrappers and the variables in front of a program (foreground-guard-gap-1129). It gives the index
 * of the first word of the program, and the time limit of a `timeout` wrapper in ms (the shortest one, if there are two).
 */
export function skipWrappers(words: readonly string[]): { readonly at: number; readonly limitMs: number | null } {
  let at = 0;
  let limitMs: number | null = null;
  for (;;) {
    const word = words[at] ?? "";
    // The call operator of PowerShell, and a variable of the line: `& headroom run`, `CI=1 headroom run`.
    if (word === "&" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      at += 1;
      continue;
    }
    const name = programName(word);
    if (!WRAPPERS.has(name)) return { at, limitMs };
    at += 1;
    const valued = WRAPPER_VALUE_OPTIONS.get(name);
    // The options of the wrapper, and the variables of `env`.
    while (at < words.length) {
      const next = words[at] ?? "";
      if (next === "--") {
        at += 1;
        break;
      }
      if (next.startsWith("-") && next.length > 1) {
        at += valued?.has(next) ? 2 : 1;
        continue;
      }
      if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        at += 1;
        continue;
      }
      break;
    }
    if (name === "timeout") {
      const match = TIMEOUT_DURATION.exec(words[at] ?? "");
      if (match) {
        const ms = Number(match[1]) * (TIMEOUT_UNIT_MS[match[2] ?? ""] ?? 1000);
        // `timeout 0` runs with no limit.
        if (ms > 0) limitMs = limitMs === null ? ms : Math.min(limitMs, ms);
        at += 1;
      }
    }
  }
}

/**
 * This function gives each `headroom run` of a command line, with the options that the command line tool reads (H208). The
 * function reads the options with the table of the tool, so an option after `--` is an argument of the command. The list
 * has no run that the tool refuses at once: an unknown option, no command, `--detach` with no `--job` or a wrong `--wait`.
 * Such a run does not wait for a grant.
 */
export function runParts(command: string): RunPart[] {
  if (!HEADROOM_RUN.test(command)) return [];
  const runs: RunPart[] = [];
  for (const words of commandWords(command)) {
    // The call operator of PowerShell (`& headroom run ...`), the variables and the wrappers (`timeout 600 headroom run ...`).
    const { at, limitMs } = skipWrappers(words);
    if (programName(words[at] ?? "") !== "headroom" || words[at + 1] !== "run") continue;
    try {
      const { values, positionals } = parseArgs({ args: words.slice(at + 2), options: RUN_OPTIONS, allowPositionals: true });
      const detach = values.detach === true;
      if (positionals.length === 0 || (detach && values.job === undefined)) continue;
      runs.push({ detach, waitMs: parseTime(values.wait ?? RUN_WAIT_DEFAULT), job: values.job ?? null, limitMs, words: positionals });
    } catch {
      // The tool refuses this run before it asks for a lease, so the run does not wait.
    }
  }
  return runs;
}

/**
 * This function guards a `headroom run` that waits for its grant in the foreground of a tool call (H208). At the timeout of
 * the call, Claude Code moves the call to the background. There, the stop of idle background shells ends the job with no
 * exit code. Thus while a lease waits for memory, the function refuses a run with no `--detach` whose `--wait` is not shorter
 * than the timeout. A call that starts in the background has no time in the foreground, so each wait counts. The function
 * reads the status only for a run with no `--detach` that can pass the timeout. It gives the reason to refuse the command, or `null` to let it go on.
 *
 * H209: the job also takes time after its grant. Thus the function adds the expected run time of each job (`runTime`) to its
 * wait. The function reads it only while a lease waits. A job with no past run adds nothing.
 */
export function foregroundRunReason(command: string, call: ToolCall, status: () => Status | null, runTime?: RunTimeRead): string | null {
  const runs = runParts(command).filter((run) => !run.detach);
  const first = runs[0];
  if (first === undefined) return null;
  // foreground-guard-gap-1129: a `timeout N` wrapper that ends before the wait ends a job that waits, as the tool call does.
  const cut = runs.find((run) => run.limitMs !== null && run.limitMs <= run.waitMs);
  // The runs of one line come one after the other, so their times add up. A wrapper limit caps the time of its run.
  const capped = (run: RunPart, ms: number): number => Math.min(ms, run.limitMs ?? Number.POSITIVE_INFINITY);
  const foregroundMs = runs.reduce((sum, run) => sum + capped(run, run.waitMs), 0);
  if (runTime === undefined && !call.background && cut === undefined && foregroundMs < call.timeoutMs) return null;
  const read = status();
  if (!read) return null;
  const waiting = waitingForRoom(read);
  if (waiting === 0) return null;
  const times = runs.map((run) => runTime?.(run, command) ?? null);
  const totalMs = runs.reduce((sum, run, at) => sum + capped(run, run.waitMs + (times[at]?.ms ?? 0)), 0);
  if (!call.background && cut === undefined && totalMs < call.timeoutMs) return null;
  const jobs = waiting === 1 ? "1 job already waits for memory or for the start cap" : `${waiting} jobs already wait for memory or for the start cap`;
  const named = cut ?? first;
  const name = named.job ?? "<name>";
  const form = command.replace(HEADROOM_RUN, (run) => `${run} --detach${named.job === null ? " --job <name>" : ""}`);
  const detached = `Send it as a detached job: ${form}. Then "headroom job ${name}" gives its state.`;
  if (call.background) {
    return (
      `headroom: ${jobs}, and this tool call starts in the background. There, the stop of idle background shells ends ` +
      `a job that waits, with no exit code. ${detached}`
    );
  }
  if (cut !== undefined && cut.limitMs !== null) {
    return (
      `headroom: ${jobs}. This headroom run waits up to ${elapsedText(cut.waitMs)} for its grant, and its timeout wrapper ` +
      `stops it at ${elapsedText(cut.limitMs)}. Then the job ends in the queue with no exit code. ${detached} Or give a ` +
      `--wait shorter than the wrapper limit and the timeout of the call, for example --wait 8m with a timeout of 600000.`
    );
  }
  const what =
    runs.length === 1
      ? `This headroom run waits up to ${elapsedText(first.waitMs)} for its grant`
      : `The ${runs.length} headroom runs of this command wait one after the other, up to ${elapsedText(foregroundMs)} in all, for their grants`;
  const runMs = times.reduce((sum, time) => sum + (time?.ms ?? 0), 0);
  const pastRuns = times.reduce((sum, time) => sum + (time?.runs ?? 0), 0);
  // H209: the wait of the short form leaves the run time of the job inside the longest timeout.
  const waitMin = Math.min(8, Math.ceil((CALL_TIMEOUT_MAX_MS - runMs) / (60_000 * runs.length)) - 1);
  const ran = runMs === 0 ? "" : ` and then runs for about ${elapsedText(runMs)} (the 90th percentile of ${pastRuns} past ${pastRuns === 1 ? "run" : "runs"})`;
  const short =
    runMs === 0
      ? " Or give waits that add up to less than the timeout of the call, for example --wait 8m with a timeout of 600000."
      : waitMin < 1
        ? ""
        : ` Or give a wait that leaves the run time inside the timeout of the call, for example --wait ${waitMin}m with a timeout of 600000.`;
  return (
    `headroom: ${jobs}. ${what}${ran}, and the tool call ends at ${elapsedText(call.timeoutMs)}. At that time, Claude Code moves ` +
    `the call to the background, and the stop of idle background shells ends the job with no exit code. ${detached}${short}`
  );
}

/** The answer of the hook to Claude Code: a refusal of the tool call, or an empty object that lets it go on. */
export type HookOutput =
  | { readonly hookSpecificOutput: { readonly hookEventName: "PreToolUse"; readonly permissionDecision: "deny"; readonly permissionDecisionReason: string } }
  | { readonly hookSpecificOutput: { readonly hookEventName: "PreToolUse"; readonly additionalContext: string } }
  | Record<string, never>;

/**
 * This function gives the answer of the hook for one PreToolUse event. A light command goes on at once. The status of the
 * engine costs more than the rating. Thus the function reads it only for a heavy command, or for a `headroom run` that
 * waits in the foreground (H208). `runTime` gives the expected run time of such a run (H209).
 */
export function hookOutput(event: unknown, status: () => Status | null, runTime?: RunTimeRead): HookOutput {
  // The same reading of the command as the old process hook: a value that is not a string becomes its text.
  const input = (event as { tool_input?: { command?: unknown; timeout?: unknown; run_in_background?: unknown } } | null)?.tool_input;
  const command = String(input?.command ?? "");
  const run = foregroundRunReason(command, toolCallOf(input), status, runTime);
  if (run) return denied(run);
  if (!isHeavy(command) || HEADROOM_RUN.test(command)) return {};
  const reason = decide(command, status());
  return reason ? denied(reason) : {};
}

/**
 * This function gives the answer of the hook that lets a tool call go on with a notice that the session reads (H294). The
 * answer has no permission decision, so the usual permission rules of the session still apply to the call.
 */
export function noticed(text: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } };
}

/** This function gives the answer of the hook that refuses a tool call, with the reason that the session reads. */
export function denied(reason: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}
