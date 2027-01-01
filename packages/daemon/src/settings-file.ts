/** The read of a settings file of the daemon. A file that is absent is no setting, and a bad file is an error with its kind. */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { settingsFault } from "@headroom/core";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { errorMessage } from "@mark1russell7/text";

/** This function reads the file `path` with `parse`. It gives `null` when the file does not exist, and an error for a bad file. It does not throw. */
export function loadSettings<T>(path: string, parse: (text: string) => T, readText: (path: string) => string = (file) => readFileSync(file, "utf8")): T | Error | null {
  try {
    return parse(readText(path));
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return null;
    return withErrorKind(new Error(`${basename(path)} is not usable: ${errorMessage(error)}`, { cause: error }), settingsFault(error));
  }
}
