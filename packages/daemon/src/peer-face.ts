/**
 * The words of `resources.peer`: its input, its description and its errors (h275). The procedure and `headroom peer` read
 * them here. Thus the help text of the command is the text of the procedure, and not a second text.
 */
import type { PeerErrorCode } from "@headroom/core";
import type { ProcedureMetadata } from "@procedures/client";
import { z } from "zod";

const Port = z.number().int().min(1).max(65_535);

/** The input of `resources.peer`: the two ports of a loopback connection, as its server sees them. */
export const PeerInput: z.ZodObject<{ localPort: z.ZodNumber; remotePort: z.ZodNumber }> = z.object({
  localPort: Port.describe("The local port that the site sees: the port of its listener"),
  remotePort: Port.describe("The remote port that the site sees: the port of the client"),
});
export type PeerInput = z.infer<typeof PeerInput>;

/** Each error code of `resources.peer`, with its cause on each platform. */
export const PEER_ERRORS: Readonly<Record<PeerErrorCode, string>> = {
  NO_CONNECTION: "no process has a loopback connection with the two ports, or more than one has it. On Linux, this includes a process whose /proc/<pid>/fd the daemon cannot read",
  PEER_GONE: "the process ended before the end of the read, or a new process has its process ID",
  NOT_SUPPORTED: "the platform does not give the process of a connection. Windows and Linux give it",
};

/** The metadata of `resources.peer`. */
export const PEER_META: ProcedureWords & Omit<ProcedureMetadata, "description" | "args"> = {
  description: [
    "Give the process at the other end of a loopback TCP connection, the nearest Claude Code process above it, its session and its role (H46).",
    "Also give the services of the process and of its parent, with their program and account (H266).",
    "On Windows, Claude Code is claude.exe, and the services are Windows services.",
    "On Linux, Claude Code is claude, or a program at .../claude/versions/<version>, and the service is a system service of systemd (H272, H274, H284).",
    `Errors: ${Object.entries(PEER_ERRORS).map(([code, cause]) => `${code}: ${cause}.`).join(" ")}`,
  ].join(" "),
  args: ["localPort", "remotePort"],
  output: "json",
  effects: { reads: ["headroom", "process"], writes: [], destructive: false },
};

/** The part of the metadata of a procedure that its help text uses. */
export interface ProcedureWords {
  readonly description: string;
  /** The fields of the input that the command takes by position. */
  readonly args: string[];
}

/** The columns of the help text of `headroom`. */
const HELP_COLUMNS = 118;
/** The indent of the text below the line of a command. */
const HELP_INDENT = " ".repeat(15);

/** This function breaks a text at its spaces into lines with the indent of the help text. */
function indented(text: string): string[] {
  const lines: string[] = [];
  let line = HELP_INDENT;
  for (const word of text.split(" ")) {
    if (line.trim() !== "" && line.length + 1 + word.length > HELP_COLUMNS) {
      lines.push(line);
      line = HELP_INDENT;
    }
    line += line === HELP_INDENT ? word : ` ${word}`;
  }
  return [...lines, line];
}

/** This function gives the line of a command from its procedure: the fields by position, then the options of the command. */
export function procedureUsage(command: string, meta: ProcedureWords, options = ""): string {
  return [`headroom ${command}`, ...meta.args.map((name) => `<${name}>`), ...(options === "" ? [] : [options])].join(" ");
}

/**
 * This function gives the help text of a command from its procedure. It has the line of the command and the description of
 * the procedure and of each field. The mark of a roadmap row, for example `(H46)`, goes away.
 */
export function procedureHelp(command: string, meta: ProcedureWords, input: z.ZodObject, options = "", more = ""): string {
  const fields = meta.args.map((name) => `<${name}>: ${(input.shape[name] as z.ZodType | undefined)?.description ?? "no description"}.`);
  const text = meta.description.replace(/ \(H\d+(?:, H\d+)*\)/g, "");
  return [procedureUsage(command, meta, options), ...[text, ...fields, ...(more === "" ? [] : [more])].flatMap(indented)].join("\n");
}

/** The line of `headroom peer`. */
export const PEER_USAGE: string = procedureUsage("peer", PEER_META, "[--json]");
/** The help text of `headroom peer`, from the procedure. */
export const PEER_HELP: string = procedureHelp("peer", PEER_META, PeerInput, "[--json]", "Each error: exit 3.");
