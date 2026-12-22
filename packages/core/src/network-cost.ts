/**
 * The cost and the reach of the network (H39). Windows tells if the connection reaches the internet, and if it is
 * metered, for example a phone hotspot. Linux tells only if a default route exists. This file has the pure functions.
 * They are the parsers of the two reads, the rule that finds a job with a big download, and the line of `headroom status`.
 */

import type { JobKey } from "./predict.ts";

/** The state of the network at one read. A value that the computer does not tell is `null`. */
export interface NetworkCost {
  /** True when the network reaches the internet, false when it does not. */
  readonly online: boolean | null;
  /** True when the user pays for the data or has a limit of data, for example on a phone hotspot. */
  readonly metered: boolean | null;
}

/** The size of `NL_NETWORK_CONNECTIVITY_HINT` in bytes: two enums of 4 bytes, three flags and one byte of padding. */
export const CONNECTIVITY_HINT_SIZE = 12;

/** The levels of `NL_NETWORK_CONNECTIVITY_LEVEL_HINT` with no internet: none, and local access. */
const OFFLINE_LEVELS: ReadonlySet<number> = new Set([1, 2]);
/** The level with full internet access. The constrained level (4) is a portal that wants a login, so its state is not known. */
const INTERNET_ACCESS = 3;
const UNRESTRICTED = 1;
/** The costs of `NL_NETWORK_CONNECTIVITY_COST_HINT` with a limit: a fixed amount of data, and a price for each byte. */
const METERED_COSTS: ReadonlySet<number> = new Set([2, 3]);

/**
 * This function reads the answer of `GetNetworkConnectivityHint` of Windows. A connection is metered when its cost is
 * fixed or variable, when the computer roams, or when the data is over its limit. An unknown level or cost gives `null`.
 */
export function parseConnectivityHint(buffer: Buffer): NetworkCost | null {
  if (buffer.length < CONNECTIVITY_HINT_SIZE - 1) return null;
  const level = buffer.readInt32LE(0);
  const cost = buffer.readInt32LE(4);
  const overLimit = buffer.readUInt8(9) !== 0;
  const roaming = buffer.readUInt8(10) !== 0;
  return {
    online: level === INTERNET_ACCESS ? true : OFFLINE_LEVELS.has(level) ? false : null,
    metered: METERED_COSTS.has(cost) || overLimit || roaming ? true : cost === UNRESTRICTED ? false : null,
  };
}

/** The flag of a route that is up. */
const RTF_UP = 1;

/** This function tells if the text of `/proc/net/route` has a default route of IPv4 that is up. */
function hasDefaultRoute4(text: string): boolean {
  return text.split("\n").slice(1).some((line) => {
    const [iface, destination, , flags, , , , mask] = line.trim().split(/\s+/);
    return iface !== "lo" && destination === "00000000" && mask === "00000000" && (Number.parseInt(flags ?? "0", 16) & RTF_UP) !== 0;
  });
}

/** This function tells if the text of `/proc/net/ipv6_route` has a default route of IPv6 that is up. The kernel keeps a refused default route on `lo`. */
function hasDefaultRoute6(text: string): boolean {
  return text.split("\n").some((line) => {
    const fields = line.trim().split(/\s+/);
    return /^0{32}$/.test(fields[0] ?? "") && fields[1] === "00" && fields.at(-1) !== "lo" && (Number.parseInt(fields[8] ?? "0", 16) & RTF_UP) !== 0;
  });
}

/**
 * This function gives the state of the network of Linux from its route tables. The network is online when a default
 * route exists. The kernel does not tell a cost, so `metered` is `null`. With no table, the function gives `null`.
 */
export function parseRoutes(route4: string | null, route6: string | null): NetworkCost | null {
  if (route4 === null && route6 === null) return null;
  return { online: hasDefaultRoute4(route4 ?? "") || hasDefaultRoute6(route6 ?? ""), metered: null };
}

/** The commands with a big download that are not an install: image pulls, clones and the browsers of Playwright. */
const DOWNLOADS: readonly { readonly what: string; readonly test: RegExp }[] = [
  { what: "a Docker pull", test: /(^|\s)(docker|podman)(\s+image)?\s+pull(\s|$)|(^|\s)(docker\s+compose|docker-compose)\s(.*\s)?pull(\s|$)/ },
  { what: "a git clone", test: /(^|\s)git\s(.*\s)?clone(\s|$)/ },
  { what: "a browser download", test: /(^|\s)playwright\s+install(\s|$)/ },
];

/** The option of a package manager that uses only its local store. */
const OFFLINE_OPTION = /(^|\s)--offline(\s|=true|$)/;

/**
 * This function tells which big download a job makes, for example "an install", or gives `null` for each other job. An
 * install with `--offline` downloads nothing.
 */
export function downloadOf(key: Pick<JobKey, "kind" | "command"> | null): string | null {
  if (key === null || OFFLINE_OPTION.test(key.command)) return null;
  const found = DOWNLOADS.find((each) => each.test.test(key.command));
  if (found !== undefined) return found.what;
  return key.kind === "install" ? "an install" : null;
}

/** This function gives the line of `headroom status` for a metered or an offline network, or `null` for a normal network. */
export function networkLine(network: NetworkCost | null | undefined): string | null {
  if (network == null) return null;
  if (network.online === false) return "Network: offline. A new job with a big download waits. --any-network starts it.";
  if (network.metered === true) return "Network: metered. A new job with a big download waits. --any-network starts it.";
  return null;
}
