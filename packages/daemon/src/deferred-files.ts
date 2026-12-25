/**
 * The files of the starts of the detached jobs that wait. The daemon holds each start in its memory, and a crash loses
 * that memory. With one file for each waiting job, the next daemon starts the job at its grant.
 *
 * A start holds the environment of the job, and that can hold tokens. Thus the start does not go to the database, which
 * reports and backups read. The protection of a file:
 * - The folder has the mode 700 and each file has the mode 600. Only this user reads them.
 * - On Windows, the Data Protection API seals the bytes with a key of the user (`userSeal`).
 * - A file exists only while its job waits. The daemon deletes it before it starts the client.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Seal } from "@headroom/core";
import { z } from "zod";
import type { DeferredStart } from "./deferred.ts";
import type { KeptLimit } from "./wait-limit.ts";

/** The start of a detached job that waits, with the facts that the next daemon needs. */
export interface KeptStart extends KeptLimit {
  /** The ID of the lease. */
  readonly id: string;
  readonly start: DeferredStart;
  /** The trace of the request, so the job start joins it also after a crash. */
  readonly traceparent?: string | undefined;
}

/** The place that keeps the starts of the waiting jobs through a crash. */
export interface StartKeeper {
  /** This function keeps a start. It throws when the write fails. */
  save(kept: KeptStart): void;
  /** This function deletes the start of a lease. A lease with no kept start is not an error. */
  drop(id: string): void;
  /** This function gives each kept start. The start is `null` for a file that this user cannot open, or that is damaged. */
  read(): { readonly id: string; readonly kept: KeptStart | null }[];
}

/** A lease ID is letters, digits and hyphens. Thus an ID cannot name a file outside the folder. */
const ID = /^[A-Za-z0-9-]{1,64}$/;
const SUFFIX = ".start";
/** The mode of the folder: only this user opens it. */
const FOLDER_MODE = 0o700;
/** The mode of a file: only this user reads it. */
const FILE_MODE = 0o600;

const Kept = z.object({
  id: z.string().regex(ID),
  start: z.object({ args: z.array(z.string()), cwd: z.string().min(1), env: z.record(z.string(), z.string()), log: z.string().min(1), waitMs: z.number().positive().optional() }),
  deadline: z.number().optional(),
  holderRan: z.boolean().optional(),
  traceparent: z.string().optional(),
});

/** This class keeps the starts in a folder of this user. */
export class DeferredFiles implements StartKeeper {
  readonly #dir: string;
  readonly #seal: Seal | null;

  /** `seal` is the answer of `userSeal()`: `null` when the mode of a file is its protection. */
  constructor(dir: string, seal: Seal | null) {
    this.#dir = dir;
    this.#seal = seal;
  }

  /** This function writes a temporary file first and then renames it. Thus a crash does not leave half a file under the ID. */
  save(kept: KeptStart): void {
    if (!ID.test(kept.id)) throw withErrorKind(new Error("the ID of the lease cannot name a file"), "invalid");
    const plain = Buffer.from(JSON.stringify(kept));
    const bytes = this.#seal === null ? plain : this.#seal.seal(plain);
    mkdirSync(this.#dir, { recursive: true, mode: FOLDER_MODE });
    // `mkdirSync` does not change the mode of a folder that exists.
    chmodSync(this.#dir, FOLDER_MODE);
    const path = this.#path(kept.id);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      // The mode counts only for a new file, so an old temporary file goes first.
      rmSync(temporary, { force: true });
      writeFileSync(temporary, bytes, { mode: FILE_MODE, flag: "wx" });
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  drop(id: string): void {
    if (ID.test(id)) rmSync(this.#path(id), { force: true });
  }

  /** This function also deletes the temporary files of a write that a crash cut. */
  read(): { id: string; kept: KeptStart | null }[] {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return [];
    }
    const found: { id: string; kept: KeptStart | null }[] = [];
    for (const name of names.toSorted()) {
      if (name.endsWith(".tmp")) rmSync(join(this.#dir, name), { force: true });
      const id = name.endsWith(SUFFIX) ? name.slice(0, -SUFFIX.length) : "";
      if (ID.test(id)) found.push({ id, kept: this.#open(id) });
    }
    return found;
  }

  #path(id: string): string {
    return join(this.#dir, `${id}${SUFFIX}`);
  }

  #open(id: string): KeptStart | null {
    try {
      const bytes = readFileSync(this.#path(id));
      const plain = this.#seal === null ? bytes : Buffer.from(this.#seal.open(bytes));
      const kept = Kept.parse(JSON.parse(plain.toString("utf8")));
      return kept.id === id ? kept : null;
    } catch {
      // The error of a parser can hold a part of the text, so it goes nowhere.
      return null;
    }
  }
}
