/** The texts of the safe stop for `headroom status` and `headroom config`, and the values of its two settings. */
import { countText, SAFE_STOP_HANDLES, SAFE_STOP_IMAGES_DEFAULT, safeStopText, type Config, type ConfigChange, type SafeStopStatus } from "@headroom/core";
import { resolve } from "node:path";
import type { Printer } from "@mark1russell7/text/print";
import { when } from "./reap-cli.ts";

/** The use text of the settings of the safe stop. */
export const SAFE_STOP_USAGE =
  "headroom config safe-stop-images <image>[,<image>]|off|--clear [--ask <id>], for example SystemSettings.exe, or headroom config safe-stop-dry-run on|off|--clear";
/** The use text of the setting of the folder of the asks. */
export const ASKS_FOLDER_USAGE = "headroom config asks-folder <path>, or headroom config asks-folder --clear (no folder, so the safe stop gets no new program)";

/** This function gives the lines of the safe stop for `headroom status`. A daemon of an older version gives no line. */
export function safeStopLines(status: SafeStopStatus | undefined): string[] {
  if (status === undefined) return [];
  if (status.images.length === 0) return ["Safe stop: off. headroom stops no program that fills the memory with its handles."];
  const free = Math.round((1 - status.commitRatio) * 100);
  const mode = status.dryRun ? " Dry run: headroom only writes a record." : "";
  const lines = [`Safe stop: ${status.images.join(", ")}, above ${countText(status.handles)} handles with ${free} % or less of the commit free.${mode}`];
  for (const record of status.last) lines.push(`  ${when(record.at)}  ${record.outcome}: ${safeStopText(record)}`);
  return lines;
}

/** The settings that the lines of the safe stop read. */
type SafeStopSettings = Partial<Pick<Config, "safeStopImages" | "safeStopDryRun" | "asksFolder">>;

/** This function gives the lines of the settings for `headroom config`. A daemon of an older version gives no line. */
export function safeStopConfigLines(config: SafeStopSettings): string[] {
  const images = config.safeStopImages;
  if (!Array.isArray(images)) return [];
  const named = images.length === SAFE_STOP_IMAGES_DEFAULT.length && images.every((image, index) => image === SAFE_STOP_IMAGES_DEFAULT[index]) ? " (the default)" : "";
  return [
    images.length === 0
      ? "safe-stop-images: off. headroom stops no program that fills the memory with its handles."
      : `safe-stop-images: ${images.join(", ")}${named}. headroom stops such a program above ${countText(SAFE_STOP_HANDLES)} handles when the commit is almost full.`,
    config.safeStopDryRun === true
      ? "safe-stop-dry-run: on. The safe stop writes a record and stops no process."
      : "safe-stop-dry-run: off (the default). The safe stop stops the process and writes a record.",
    ...(config.asksFolder === undefined
      ? []
      : [config.asksFolder === null ? "asks-folder: not set. The safe stop gets no new program." : `asks-folder: ${config.asksFolder}. A new program of the safe stop needs an answered ask in it.`]),
  ];
}

/**
 * This function gives the change of the settings for `headroom config safe-stop-images` and `safe-stop-dry-run`. It gives
 * `undefined` for a wrong use. The daemon checks each image.
 */
export function safeStopChange(name: string, value: string | undefined, clear: boolean, extra: boolean): ConfigChange | undefined {
  if ((value === undefined) === !clear || extra || value === "") return undefined;
  if (name === "safe-stop-images") return { safeStopImages: value === undefined ? null : value === "off" ? [] : value.split(",").map((image) => image.trim()) };
  if (value !== undefined && value !== "on" && value !== "off") return undefined;
  return { safeStopDryRun: value === undefined ? null : value === "on" };
}

/** This function writes the lines of the safe stop for `headroom status` to the output of the printer. */
export function printSafeStop(printer: Printer, status: SafeStopStatus | undefined): void {
  for (const line of safeStopLines(status)) printer.line(line);
}

/** This function writes the lines of the two settings for `headroom config` to the output of the printer. */
export function printSafeStopConfig(printer: Printer, config: SafeStopSettings): void {
  for (const line of safeStopConfigLines(config)) printer.line(line);
}

/** This function writes the use text of the two settings to the error stream of the printer. It gives the exit code 2. */
export function safeStopUsage(printer: Printer): 2 {
  printer.error(`Usage: ${SAFE_STOP_USAGE}`);
  return 2;
}

/** The input of `config.set` for the two settings of the safe stop, with the ask that approves a new program. */
export type SafeStopInput = ConfigChange & { readonly ask?: string };

/**
 * This function gives the input of `config.set` for `headroom config safe-stop-images` and `safe-stop-dry-run`. `--ask` is only
 * for a list with programs. It gives `undefined` for a wrong use.
 */
export function safeStopInput(name: string, value: string | undefined, options: { readonly clear: boolean; readonly extra: boolean; readonly ask: string | undefined }): SafeStopInput | undefined {
  const { clear, extra, ask } = options;
  const change = safeStopChange(name, value, clear, extra);
  if (change === undefined || ask === undefined) return change;
  return ask === "" || (change.safeStopImages ?? []).length === 0 ? undefined : { ...change, ask };
}

/** This function gives the change for `headroom config asks-folder`, or `undefined` for a wrong use. A relative path resolves in the folder of the caller. */
export function asksFolderChange(value: string | undefined, clear: boolean, extra: boolean): ConfigChange | undefined {
  if ((value === undefined) === !clear || extra || value === "") return undefined;
  return { asksFolder: value === undefined ? null : resolve(value) };
}

/** This function writes the use text of the folder of the asks to the error stream of the printer. It gives the exit code 2. */
export function asksFolderUsage(printer: Printer): 2 {
  printer.error(`Usage: ${ASKS_FOLDER_USAGE}`);
  return 2;
}
