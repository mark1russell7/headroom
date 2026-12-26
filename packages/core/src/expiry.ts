/**
 * The things that expire: the certificate of a server, the trust of a package registry, a token or a key. Each one has a
 * record in the setting `expiry`: a name, and its end date or the `https` address of its server.
 *
 * - A date is input data of a person. headroom does not read the token or the key, and a record holds no secret.
 * - An address gives the end of the certificate that the server sends. The daemon reads it, so a new certificate moves the
 *   end with no change of the record.
 *
 * Each record is an instance of the kind `expiry`, with the days that are left. The alert starts before the end.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_SETTINGS } from "./error-kinds.ts";

/** The time of one day. */
const DAY_MS = 86_400_000;

/** The largest count of records in the setting `expiry`. It bounds the instances, the alerts and the series of the metric. */
export const EXPIRY_MAX = 50;

/** The name of a record: letters, digits, `.`, `-` and `_`, as the name of a health check. */
const EXPIRY_NAME: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** An end date: a day, or a day and a time with its zone. */
const DATE: RegExp = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** The records of the setting `expiry`: a date or an `https` address, by name. */
export type ExpiryRecords = Readonly<Record<string, string>>;

/** The last read of the certificate of an address. */
export interface CertificateRead {
  /** The end of the certificate, or `null` before the first good read. A later read that fails keeps the last end. */
  readonly endsAt: number | null;
  /** The time of the last read. */
  readonly checkedAt: number;
  /** The error of the last read, or `null`. */
  readonly error: string | null;
}

/** One thing that expires, with its end. */
export interface Expiry {
  readonly name: string;
  /** `date`: the end is in the record. `certificate`: the end comes from the certificate of the server. */
  readonly source: "date" | "certificate";
  /** The date or the address of the record. */
  readonly value: string;
  /** The end, or `null` when no read of the certificate gave one. */
  readonly endsAt: number | null;
  /** The time that is left, in days with one decimal. It is below 0 after the end, and `null` with no end. */
  readonly daysLeft: number | null;
  /** The error of the last read of the certificate, or `null`. */
  readonly error: string | null;
}

/** This function gives the time of an end date, or `null` when the text is not a date. A day with no time ends at its start in UTC. */
function endOf(text: string): number | null {
  const match = DATE.exec(text);
  const day = match?.[1];
  if (day === undefined) return null;
  const at = Date.parse(text);
  // The parser moves a day that does not exist, for example 02-30, to the next month.
  const start = Date.parse(day);
  return Number.isNaN(at) || Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== day ? null : at;
}

/** This function gives the `https` address of a record as host and port, or `null` when the text is not such an address. */
export function certificateAddress(text: string): { readonly host: string; readonly port: number } | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port === "" ? 443 : Number(url.port) };
}

/**
 * This function examines the records of the setting `expiry`. It gives them in their normal form: a date stays, and an
 * address keeps only its origin. A bad name, a bad date or a different address gives an error with the cause.
 */
export function checkExpiry(records: ExpiryRecords): Record<string, string> {
  const entries = Object.entries(records);
  if (entries.length > EXPIRY_MAX) throw withErrorKind(new Error(`The setting expiry has ${entries.length} records. The limit is ${EXPIRY_MAX}.`), BAD_SETTINGS);
  const result: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!EXPIRY_NAME.test(name)) throw withErrorKind(new Error(`The name "${name}" of a record of expiry is not valid. Use letters, digits, ".", "-" and "_".`), BAD_SETTINGS);
    const text = value.trim();
    if (endOf(text) !== null) result[name] = text;
    else if (certificateAddress(text) !== null) result[name] = new URL(text).origin;
    // The error does not repeat the value, because a person can write a key here by mistake.
    else throw withErrorKind(new Error(`The value of ${name} is not an end date (2027-03-31) and not an https address. Do not write a token or a key here.`), BAD_SETTINGS);
  }
  return result;
}

/** This function reads the stored records. A text that is not an object of strings, and a bad record, give no record. */
export function expiryRecordsOf(text: string | undefined): ExpiryRecords {
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return checkExpiry(Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
  } catch {
    return {};
  }
}

/** This function gives each thing that expires, the nearest end first. A thing with no known end goes last. */
export function expiries(records: ExpiryRecords, certificates: ReadonlyMap<string, CertificateRead>, now: number): Expiry[] {
  const list = Object.entries(records).map(([name, value]): Expiry => {
    const date = endOf(value);
    const read = date === null ? certificates.get(value) : undefined;
    const endsAt = date ?? read?.endsAt ?? null;
    return {
      name,
      source: date === null ? "certificate" : "date",
      value,
      endsAt,
      daysLeft: endsAt === null ? null : Math.floor(((endsAt - now) / DAY_MS) * 10) / 10,
      error: read?.error ?? null,
    };
  });
  const end = (each: Expiry): number => each.endsAt ?? Number.POSITIVE_INFINITY;
  return list.sort((left, right) => (end(left) === end(right) ? left.name.localeCompare(right.name) : end(left) - end(right)));
}

/** This function gives the time that is left as text: "in 12 days", "in 5 hours" or "3 days ago". */
export function leftText(daysLeft: number): string {
  const size = Math.abs(daysLeft);
  const [count, unit] = size >= 2 ? [Math.floor(size), "day"] : [Math.floor(size * 24), "hour"];
  const span = `${count} ${unit}${count === 1 ? "" : "s"}`;
  return daysLeft < 0 ? `${span} ago` : `in ${span}`;
}

/** This function gives the text of the alert of a thing that expires. */
export function expiryText(expiry: Expiry): string {
  const day = expiry.endsAt === null ? "" : new Date(expiry.endsAt).toISOString().slice(0, 16).replace("T", " ");
  const left = leftText(expiry.daysLeft ?? 0);
  const verb = (expiry.daysLeft ?? 0) < 0 ? "ended" : "ends";
  const what = expiry.source === "certificate" ? `The certificate of ${expiry.name} (${expiry.value})` : expiry.name;
  const next =
    expiry.source === "certificate"
      ? "Renew the certificate. headroom reads the new end from the server."
      : `Renew it, then write the new end: headroom config expiry ${expiry.name} <date>.`;
  return `${what} ${verb} ${left}, at ${day} UTC. ${next}`;
}
