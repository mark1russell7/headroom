/** The texts and the values of the setting `person-holders` for `headroom config`. */
import type { Config, ConfigChange } from "@headroom/core";
import type { Printer } from "@mark1russell7/text/print";

/** The use text of the setting. */
export const PERSON_HOLDERS_USAGE = "headroom config person-holders <name>[,<name>]|off|--clear";

/** This function gives the line of the setting for `headroom config`. A daemon of an older version gives no line. */
export function personHoldersLines(config: Partial<Pick<Config, "personHolders">>): string[] {
  const names = config.personHolders;
  if (names === undefined) return [];
  if (names === null) return ["person-holders: the user of the daemon (the default). A lease of this holder goes to the front of the queue."];
  if (names.length === 0) return ["person-holders: off. No lease goes to the front of the queue because of its holder."];
  return [`person-holders: ${names.join(", ")}. A lease of such a holder goes to the front of the queue.`];
}

/** This function gives the change of the setting for `headroom config person-holders`, or `undefined` for a wrong use. */
export function personHoldersChange(value: string | undefined, clear: boolean, extra: boolean): ConfigChange | undefined {
  if ((value === undefined) === !clear || extra || value === "") return undefined;
  return { personHolders: value === undefined ? null : value === "off" ? [] : value.split(",").map((name) => name.trim()) };
}

/** This function writes the line of the setting to the output of the printer. */
export function printPersonHolders(printer: Printer, config: Partial<Pick<Config, "personHolders">>): void {
  for (const line of personHoldersLines(config)) printer.line(line);
}

/** This function writes the use text to the error stream of the printer. It gives the exit code 2. */
export function personHoldersUsage(printer: Printer): 2 {
  printer.error(`Usage: ${PERSON_HOLDERS_USAGE}`);
  return 2;
}
