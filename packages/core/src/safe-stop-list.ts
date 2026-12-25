/**
 * The lock on the list of the safe stop: a new program needs the word of the owner of the computer.
 *
 * A stop loses the work that a program did not save, so a session cannot add a program on its own.
 *
 * - `newSafeStopImages()` gives the new programs of a change. A program is new when the default list and the list before the
 *   change do not have it. A removal, the value off and the default list have no new program, so they need no ask.
 * - An ask is a question to the owner, with its answer. It is the file `<id>.json` in the folder of the setting `asksFolder`.
 *   `readSafeStopAsk()` reads it, and `askAllows()` tells if the owner approves one program.
 * - Each change of the list is a record in the store and an alert for 24 hours, with the holder, the two lists and the ask.
 *
 * The lock stops a mistake, not an attack. A program of the same user can write a file in the folder of the asks. Thus the
 * record keeps the path of the file, and the alert tells each change.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, textOf } from "@mark1russell7/optional/read";
import type { Alert } from "./alerts.ts";
import { isSafeStopImage, SAFE_STOP_IMAGES_DEFAULT } from "./safe-stop.ts";

/** The error code of a change that adds a program with no approved ask. */
export const SAFE_STOP_ASK_CODE = "SAFE_STOP_ASK_REQUIRED";
/** The most characters in the ID of an ask. */
export const SAFE_STOP_ASK_ID_MAX = 200;
/** The largest file of an ask, in bytes. */
const ASK_BYTES_MAX = 1_048_576;
/** The characters of an ID. A separator of folders is not in them, and the first character is not a dot. */
const ASK_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Who asks for a change of the settings, and the ask that approves it. */
export interface ConfigAuthor {
  /** The holder that makes the change: a session, a role or a user. */
  readonly by?: string | undefined;
  /** The ID of the answered ask in which the owner approves each new program of the safe stop. */
  readonly ask?: string | undefined;
}

/** An answered ask, with the parts that the lock reads. */
export interface SafeStopAsk {
  readonly id: string;
  /** The path of the file. */
  readonly file: string;
  readonly answeredBy: string | null;
  readonly answer: string;
  /** The title and the text of the ask. */
  readonly text: string;
  /** The texts of the questions of the ask, by the ID of the question. */
  readonly questions: ReadonlyMap<string, string>;
}

/** One change of the list of the safe stop. */
export interface SafeStopListChange {
  readonly at: number;
  /** The holder that made the change, or `null` when the caller gave no name. */
  readonly by: string | null;
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** The ID of the ask that approves the new programs, or `null` when the change has no new program. */
  readonly ask: string | null;
  /** The path of the file of the ask. */
  readonly askFile: string | null;
  readonly answeredBy: string | null;
}

/** One event of the lock for the telemetry: a change that the engine kept, or a change that it refused. */
export interface SafeStopListEvent extends SafeStopListChange {
  /** The new programs of the change. */
  readonly added: readonly string[];
  /** The reason of a refusal, or `null` for a change that the engine kept. */
  readonly refused: string | null;
}

/** The error of a change that adds a program with no ask that approves it. The engine changes no setting. */
export class SafeStopAskError extends Error {
  override readonly name = "SafeStopAskError";
  readonly code: string = SAFE_STOP_ASK_CODE;
  readonly images: readonly string[];

  constructor(images: readonly string[], reason: string) {
    super(`The safe stop cannot get ${images.join(", ")}: ${reason}. A stop loses unsaved work, so only the owner of the computer adds a program. Give the ID of an answered ask in which the owner approves it: --ask <id>.`);
    this.images = images;
    withErrorKind(this, "refused");
  }
}

/** This function gives the programs of the next list that the default list and the current list do not have. */
export function newSafeStopImages(current: readonly string[], next: readonly string[]): string[] {
  return next.filter((image) => !isSafeStopImage(image, SAFE_STOP_IMAGES_DEFAULT) && !isSafeStopImage(image, current));
}

/** This function tells if two lists have the same programs. The order and the case make no difference. */
export function sameSafeStopImages(one: readonly string[], two: readonly string[]): boolean {
  return one.length === two.length && one.every((image) => isSafeStopImage(image, two));
}

/** This function reads the document of an ask. It gives the reason as text when the document is not an answered ask. */
export function parseSafeStopAsk(id: string, file: string, json: string): SafeStopAsk | string {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return `the file of the ask ${id} is not JSON`;
  }
  if (!isRecord(data)) return `the file of the ask ${id} is not an ask`;
  if (data["id"] !== undefined && data["id"] !== id) return `the file of the ask ${id} has a different ID`;
  if (data["status"] !== "answered") return `the ask ${id} has no answer: its status is ${textOf(data, "status") || "not known"}`;
  const answer = (textOf(data, "answer") ?? "").trim();
  if (answer === "") return `the ask ${id} has no answer`;
  const questions = new Map<string, string>();
  if (Array.isArray(data["questions"])) for (const each of data["questions"] as unknown[]) if (isRecord(each)) questions.set(textOf(each, "id") ?? "", textOf(each, "text") ?? "");
  return { id, file, answeredBy: textOf(data, "answeredBy") || null, answer, text: `${textOf(data, "title") ?? ""}\n${textOf(data, "ask") ?? ""}`, questions };
}

/** This function reads the file of an ask. It gives the reason as text when it cannot read an answered ask. */
export function readSafeStopAsk(folder: string | null, id: string): SafeStopAsk | string {
  if (folder === null) return "the folder of the asks is not set. Set it with: headroom config asks-folder <path>";
  if (id.length > SAFE_STOP_ASK_ID_MAX || !ASK_ID.test(id)) return `${JSON.stringify(id.slice(0, SAFE_STOP_ASK_ID_MAX))} is not the ID of an ask`;
  const file = join(folder, `${id}.json`);
  let json: string;
  let open: number | null = null;
  try {
    // One open file gives the size and the text, so another file cannot take its place between the two.
    open = openSync(file, "r");
    if (fstatSync(open).size > ASK_BYTES_MAX) return `the file of the ask ${id} is too large`;
    json = readFileSync(open, "utf8");
  } catch {
    return `the folder of the asks has no readable ask ${id}`;
  } finally {
    if (open !== null) closeSync(open);
  }
  return parseSafeStopAsk(id, file, json);
}

/** What a text says of one program: it has the words `allow <image>`, it has them after a negative word, or it does not have them. */
type Said = "allowed" | "refused" | "nothing";

/** This function reads the words `allow <image>` in a text. A negative word in the same part of the sentence makes a refusal, and a refusal wins. */
function saidOf(text: string, image: string): Said {
  const words = text.toLowerCase().replace(/[`"'“”‘’*]/g, "").replace(/\s+/g, " ");
  const phrase = `allow ${image.toLowerCase().replace(/\s+/g, " ")}`;
  let said: Said = "nothing";
  for (let at = words.indexOf(phrase); at !== -1; at = words.indexOf(phrase, at + 1)) {
    const before = words.slice(0, at);
    const after = words.slice(at + phrase.length);
    if (/[\p{L}\p{N}]$/u.test(before) || /^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(after)) continue;
    const part = before.split(/[.,;:!?]/).at(-1) ?? "";
    if (/\b(?:not|never|dont|cannot|cant|no)\b/.test(part)) return "refused";
    said = "allowed";
  }
  return said;
}

/** The start of a line that agrees, after the number of a choice: `yes` or `allow`. */
const AGREES = /^(?:\d+[.)] *)?(yes|allow)\b/i;
/**
 * One line of an answer with choices: `- <question> = <choice> — <text of the choice>`. The text starts with a character that
 * is not a space, so a line of many spaces has only one match to try.
 */
const CHOICE = /^- *(\S+) = (\S+)(?: +— +(\S.*))?$/;

/**
 * This function tells if an answered ask approves one program. The owner approves it in one of two forms:
 *
 * - The answer or the text of its choice starts with `allow` and has the words `allow <image>`.
 * - The answer or its choice starts with `yes`, and the question or the answer has the words `allow <image>`. With more than
 *   one question, the text of the answered question must have the words.
 *
 * An answer that says `do not allow <image>` approves nothing, also after a `yes`. Each other answer approves nothing too. Thus a doubt is a refusal, and the owner gets a new question.
 */
export function askAllows(ask: SafeStopAsk, image: string): boolean {
  if (saidOf(ask.answer, image) === "refused") return false;
  const namesAllowed = (text: string): boolean => saidOf(text, image) === "allowed";
  const lines = ask.answer.split("\n").map((line) => line.trim());
  const choices = lines.flatMap((line) => {
    const match = CHOICE.exec(line);
    return match === null ? [] : [{ question: match[1] ?? "", choice: match[2] ?? "", text: match[3] ?? "" }];
  });
  if (choices.length === 0) {
    const verb = AGREES.exec(ask.answer)?.[1]?.toLowerCase();
    if (verb === undefined) return false;
    return namesAllowed(ask.answer) || (verb === "yes" && namesAllowed([ask.text, ...ask.questions.values()].join("\n")));
  }
  return choices.some(({ question, choice, text }) => {
    const said = text === "" ? choice : text;
    const verb = AGREES.exec(said)?.[1]?.toLowerCase();
    if (verb === undefined) return false;
    const asked = ask.questions.get(question) ?? "";
    return namesAllowed(said) || (verb === "yes" && namesAllowed(ask.questions.size > 1 ? asked : `${ask.text}\n${asked}`));
  });
}

const listText = (images: readonly string[]): string => (images.length === 0 ? "off" : images.join(", "));

/** This function gives the text of a change of the list for a person. */
export function safeStopListText(change: SafeStopListChange): string {
  const ask = change.ask === null ? "" : ` The ask is ${change.ask}${change.answeredBy === null ? "" : `, answered by ${change.answeredBy}`}.`;
  return `The list of the safe stop changed from ${listText(change.before)} to ${listText(change.after)}, by ${change.by ?? "a caller with no name"}.${ask}`;
}

/** This function gives the alert of a change of the list. Each change has its own alert. */
export function safeStopListAlert(change: SafeStopListChange): Omit<Alert, "since"> {
  return { id: `safe-stop-list:${change.at}`, kind: "safe-stop-list", subject: "the list of the safe stop", pid: null, mb: 0, message: safeStopListText(change), severity: "warning" };
}
