/**
 * The peer of a local TCP connection (H46). The peer is the process at the client end of the connection. This file also
 * finds the nearest `claude.exe` above the peer, with the session and the role of that `claude.exe`. On Linux, the program is `claude` (H272).
 * On Linux, the path of the program also shows Claude Code, because its name can be its version (H274).
 * A local site uses `resources.peer` one time for each MCP session or each keep-alive connection.
 *
 * The limit: this attribution is as strong as "the same user". It is not a security boundary. On Windows, a process of that
 * user can choose its parent with `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`. On Linux, it can change its name to `claude`
 * with `prctl`, or start a program from a path that ends in `/claude`. It can also write a session file.
 */

import { withErrorKind, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { NOT_SUPPORTED } from "./error-kinds.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { programName, sameStart } from "./owners.ts";
import type { ProcessLink, SessionInfo, TcpEndpoints, WindowsService } from "./types.ts";

/** The input of `resources.peer`: the two ports that the site sees on its loopback connection. */
export interface PeerInput {
  /** The local port of the site: the port of its listener. */
  readonly localPort: number;
  /** The remote port that the site sees: the port of the client. */
  readonly remotePort: number;
}

/** The peer of a connection, with the session and the role of its nearest `claude.exe`. */
export interface Peer {
  /** The process that holds the client end of the connection. */
  readonly pid: number;
  /** The image name of that process, for example `node.exe`. On Linux, the name in `/proc/<pid>/stat`, for example `node`. */
  readonly exe: string;
  /** The process IDs from the peer up to the nearest `claude.exe`, with the two ends. Without a live `claude.exe`, only the peer. */
  readonly via: readonly number[];
  /** The ID of the session of that `claude.exe`. It is absent when the `claude.exe` has no session file. */
  readonly sessionId?: string;
  /** The name of the session, as the owner `session:<name>` uses it. */
  readonly session?: string;
  /**
   * True when the walk found a live `claude.exe` with no session file. The check of the resolver decides it, so it also holds
   * for a Claude Code process whose name is its version, for example `2.1.312`. An anonymous peer has no field.
   */
  readonly noSessionFile?: true;
  /** The role of the session, from the role files and `roles.json` of the registry. It is absent when no role matches. */
  readonly role?: string;
  /** True when the setting `rolesFile` is not set (H57). The role is then not known, which is different from no role. */
  readonly rolesUnknown?: true;
  /**
   * The services of the peer process and of its parent: the Windows services (H266), or the systemd service (H284). A parent counts only when it started before the
   * peer. A process of no service has no field. A caller can trust a service, because only an administrator can change it.
   */
  readonly services?: readonly PeerService[];
}

/** A Windows service of a peer (H266): it runs in the peer process, or in the parent of the peer process. */
export interface PeerService extends WindowsService {
  readonly process: "peer" | "parent";
}

/** The error codes of `resources.peer`. */
export type PeerErrorCode = "NO_CONNECTION" | "PEER_GONE" | "NOT_SUPPORTED";

/**
 * The reason of a refusal of `resources.peer`. It is one of these words, so a count for each reason stays small.
 *
 * - `no-row`: no loopback connection with the two ports has a process.
 * - `two-holders`: more than one process holds a connection with the two ports.
 * - `ended-during-read`: the holder ended, or closed the socket, during the read of the socket.
 * - `new-process`: the holder ended, and a new process has its process ID.
 * - `ended-before-walk`: the holder ended before the walk to its session.
 * - `not-supported`: the platform gives no process for a connection.
 */
export type PeerRefusal = "no-row" | "two-holders" | "ended-during-read" | "new-process" | "ended-before-walk" | "not-supported";

/** The error code of each reason. The code is a part of the API. The reason is for the telemetry. */
const REFUSAL_CODES: Readonly<Record<PeerRefusal, PeerErrorCode>> = {
  "no-row": "NO_CONNECTION",
  "two-holders": "NO_CONNECTION",
  "ended-during-read": "PEER_GONE",
  "new-process": "PEER_GONE",
  "ended-before-walk": "PEER_GONE",
  "not-supported": "NOT_SUPPORTED",
};

/** The error kind of each code. A process that ended during the read is a `conflict`: the connection changed since the caller saw it. */
const CODE_KINDS: Readonly<Record<PeerErrorCode, CommonErrorKind | ErrorFault>> = {
  NO_CONNECTION: "not-found",
  PEER_GONE: "conflict",
  NOT_SUPPORTED,
};

/** An error of `resources.peer`. The procedure host sends its `code` to the caller. */
export class PeerError extends Error {
  readonly code: PeerErrorCode;
  readonly reason: PeerRefusal;

  constructor(reason: PeerRefusal, message: string) {
    super(message);
    this.name = "PeerError";
    this.code = REFUSAL_CODES[reason];
    this.reason = reason;
    withErrorKind(this, CODE_KINDS[this.code]);
  }
}

/** One role of the registry, from a role file or from `roles.json`, with the fields that `roleOf()` uses. */
export interface Role {
  readonly id: string;
  /** The status of the role, for example `active`, `parked` or `retired`. */
  readonly status: string | null;
  /** The ID of the session that holds the role. */
  readonly sessionId: string | null;
  /** The name of the session that holds the role. */
  readonly sessionName: string | null;
  /**
   * The folders of the repositories of the role, from the field `repos`, for example `~/git/Shop`. The first folder is the
   * main repository. A role with no folders has no field. Docker uses them for the owner of a compose project (H38).
   */
  readonly repos?: readonly string[] | undefined;
}

/**
 * The state of a role book (H57). `roles known`: the book has a registry file. `roles unknown`: the setting `rolesFile` is
 * not set, so headroom does not know who owns a thing. This state is not evidence of "no owner".
 */
export type RolesState = "roles known" | "roles unknown";

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The characters of a role ID. The function `isRoleId()` also refuses two adjacent hyphens and a hyphen at the end. */
const ROLE_ID = /^[a-z][a-z0-9-]{0,63}$/;

/** This function tells if a text is a role ID: lower-case letters, digits and single hyphens, with 64 characters or fewer. */
function isRoleId(id: string): boolean {
  return ROLE_ID.test(id) && !id.includes("--") && !id.endsWith("-");
}

/** This function gives the role of one entry, or `undefined` for an entry that is not an object with an `id`. */
function roleOfEntry(item: unknown): Role | undefined {
  if (!isRecord(item)) return undefined;
  const id = text(item["id"]);
  if (id === null) return undefined;
  const session = isRecord(item["session"]) ? item["session"] : {};
  const repos = Array.isArray(item["repos"]) ? (item["repos"] as unknown[]).flatMap((repo) => (typeof repo === "string" && repo.trim() !== "" ? [repo] : [])) : [];
  const role: Role = { id, status: text(item["status"]), sessionId: text(session["id"]), sessionName: text(session["name"]) };
  return repos.length === 0 ? role : { ...role, repos };
}

/**
 * This function reads the roles of `roles.json`: an object with a `roles` list, or a list. A role with no `id` is skipped.
 * A text that is not JSON gives an error.
 */
export function parseRoles(json: string): Role[] {
  const data: unknown = JSON.parse(json);
  const list: unknown = Array.isArray(data) ? data : isRecord(data) ? data["roles"] : undefined;
  if (!Array.isArray(list)) return [];
  const roles: Role[] = [];
  for (const item of list as unknown[]) {
    const role = roleOfEntry(item);
    if (role !== undefined) roles.push(role);
  }
  return roles;
}

/**
 * This function reads one role file. The name of the file without `.json` is `name`. The file must hold one role with the ID `name`.
 * Another value gives `undefined`. A text that is not JSON gives an error.
 */
export function parseRoleFile(name: string, json: string): Role | undefined {
  const role = roleOfEntry(JSON.parse(json));
  return role !== undefined && role.id === name && isRoleId(name) ? role : undefined;
}

/**
 * This function merges the two sources of the registry.
 *
 * - The file of a role replaces the entry of that role in `roles.json`, at the same place in the list.
 * - The roles with only a file come after the roles of `roles.json`, in the sequence of their IDs.
 * - A second role with the same ID does not count.
 */
export function mergeRoles(registry: readonly Role[], files: readonly Role[]): Role[] {
  const byId = new Map(files.map((role) => [role.id, role]));
  const seen = new Set<string>();
  const merged: Role[] = [];
  for (const role of registry) {
    if (seen.has(role.id)) continue;
    seen.add(role.id);
    merged.push(byId.get(role.id) ?? role);
  }
  for (const role of [...files].sort((a, b) => a.id.localeCompare(b.id))) {
    if (seen.has(role.id)) continue;
    seen.add(role.id);
    merged.push(role);
  }
  return merged;
}

/**
 * This function gives the role of a session. The registry ties each role to one session. A retired role does not match.
 *
 * 1. The role with the ID of the session wins.
 * 2. Then the role with the name of the session as its session name wins. The role `reviewer` has the session name `reviews`.
 * 3. Then the role with the name of the session as its ID wins. A parked role has no session name.
 */
export function roleOf(session: Pick<SessionInfo, "sessionId" | "name">, roles: readonly Role[]): string | undefined {
  const open = roles.filter((role) => role.status !== "retired");
  const byId = session.sessionId === "" ? undefined : open.find((role) => role.sessionId === session.sessionId);
  return (byId ?? open.find((role) => role.sessionName === session.name) ?? open.find((role) => role.id === session.name))?.id;
}

/** This function gives the time and the size of a file, or `-` for a missing file. */
function stampOf(file: string): string {
  try {
    const stats = statSync(file, { throwIfNoEntry: false });
    return stats === undefined ? "-" : `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return "-";
  }
}

/**
 * The roles of the registry, from two sources. The role files in the folder `roles` win over the entries of `roles.json`.
 *
 * - Each call reads the names of the role files, and the time and the size of each file. A change of one of them starts a new read.
 * - A file name with `.json` at its end gives a role file. A file name with a `.` at its start is a temporary file or a hidden file.
 * - A role file that is not JSON, or that holds a role with a different ID, does not count. The entry in `roles.json` then applies.
 * - A retired role stays in the list. The function `roleOf()` does not match it.
 * - The file `null` gives no roles and the state `roles unknown` (H57). The book reads no file in this state.
 */
export class RoleBook {
  #file: string | null;
  #dir: string | null;
  #stamp = "";
  #roles: readonly Role[] = [];

  /** The default folder of the role files is the folder `roles` next to the file `roles.json`. */
  constructor(file: string | null, dir: string | null = folderOf(file)) {
    this.#file = file;
    this.#dir = dir;
  }

  /** The state of the book: `roles unknown` when it has no registry file. */
  get state(): RolesState {
    return this.#file === null ? "roles unknown" : "roles known";
  }

  /**
   * This function changes the registry file. The folder `roles` next to the new file holds the role files, and the next
   * call of `roles()` reads them. The file `null` gives no roles and the state `roles unknown`.
   */
  useFile(file: string | null): void {
    this.#file = file;
    this.#dir = folderOf(file);
    this.#stamp = "";
    this.#roles = [];
  }

  /** This function gives the roles. Without the two sources, it gives no roles. A source that is not JSON does not count. */
  roles(): readonly Role[] {
    const file = this.#file;
    const dir = this.#dir;
    if (file === null || dir === null) return this.#roles;
    const names = fileNames(dir);
    const stamp = [stampOf(file), ...names.map((name) => `${name}=${stampOf(join(dir, name))}`)].join("|");
    if (stamp === this.#stamp) return this.#roles;
    let complete = true;
    let registry: Role[] = [];
    try {
      registry = parseRoles(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") complete = false;
    }
    const files: Role[] = [];
    for (const name of names) {
      try {
        const role = parseRoleFile(name.slice(0, -".json".length), readFileSync(join(dir, name), "utf8"));
        if (role !== undefined) files.push(role);
      } catch {
        complete = false;
      }
    }
    this.#roles = mergeRoles(registry, files);
    // Another program can write a file at this time. After a failed read, the next call reads the two sources again.
    this.#stamp = complete ? stamp : "";
    return this.#roles;
  }
}

/** This function gives the folder `roles` next to a registry file, or `null` with no file. */
function folderOf(file: string | null): string | null {
  return file === null ? null : join(dirname(file), "roles");
}

/** This function gives the names of the role files of a folder in their sequence. A missing folder gives no names. */
function fileNames(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
  } catch {
    return [];
  }
}

/** The sources of a peer resolver. The engine gives the sampler, its process snapshot and its sessions. */
export interface PeerSources {
  /** The TCP rows with a local port and a remote port. Without it, the platform has no peer read: `NOT_SUPPORTED`. */
  readonly tcpEndpoints?: ((localPort: number, remotePort: number) => readonly TcpEndpoints[]) | undefined;
  /** The process snapshot of the daemon, from its last read of the processes. A new read gives a new array. */
  readonly processes: () => readonly ProcessLink[];
  /** One fresh read of the processes, for a peer that is younger than the snapshot. */
  readonly freshProcesses: () => readonly ProcessLink[];
  /** The start of a live process, or `undefined` when it ended or is protected. Without it, the snapshot decides. */
  readonly processStart?: ((pid: number) => number | undefined) | undefined;
  /** The path of the program of a live process, or `undefined` (H274). Without it, only the name shows Claude Code. */
  readonly programPath?: ((pid: number) => string | undefined) | undefined;
  /** The Windows services of a process (H266). Without it, a peer has no services. */
  readonly servicesOfProcess?: ((pid: number) => readonly WindowsService[]) | undefined;
  /** The sessions of the daemon, from its last read of the session files. A new read gives a new array. */
  readonly sessions: () => readonly SessionInfo[];
  /** One fresh read of the session files, for a session that is younger than the last read. */
  readonly freshSessions: () => readonly SessionInfo[];
  /** The roles of the registry. */
  readonly roles: () => readonly Role[];
  /** The state of the roles (H57). Without it, the roles are known. */
  readonly rolesState?: (() => RolesState) | undefined;
}

/** The walk from one peer process, which stays the same for the life of that process. */
interface Chain {
  readonly pid: number;
  readonly startedAt: number | undefined;
  readonly exe: string;
  /** The process IDs from the peer up to the `claude.exe`, or only the peer. */
  readonly via: readonly number[];
  /** The nearest `claude.exe`, or `undefined` when the walk found none. */
  readonly claude: { readonly pid: number; readonly startedAt: number | undefined } | undefined;
  /** The parent of the peer, when it started before the peer (H266). */
  readonly parent: number | undefined;
}

/** The most steps of a walk from the peer up to a `claude.exe`. */
export const PEER_MAX_DEPTH = 16;
/** The most walks in the cache. A full cache removes its oldest walk. */
const MAX_CHAINS = 256;

/** This function tells if an address is a loopback address: `127.0.0.0/8`, `::1`, or `127.0.0.0/8` mapped into IPv6. */
export function isLoopback(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(address) || /^::ffff:127\./.test(address);
}


/**
 * This function tells if a process can be the parent of a child. The parent must start at or before the child. A later
 * start shows a process ID that is in use again. An unknown start stops the walk, because the walk fails closed.
 */
export function startedFirst(parent: ProcessLink, child: ProcessLink): boolean {
  return parent.pid !== child.pid && parent.startedAt !== undefined && child.startedAt !== undefined && parent.startedAt <= child.startedAt;
}

/** This function finds a process with its start. An entry with no start gets the live start. */
function find(list: readonly ProcessLink[], pid: number, start: number | undefined): ProcessLink | undefined {
  const entry = list.find((info) => info.pid === pid);
  if (entry === undefined || start === undefined) return entry;
  if (entry.startedAt === undefined) return { ...entry, startedAt: start };
  return sameStart(entry.startedAt, start) ? entry : undefined;
}

/**
 * The end of the path of the program of Claude Code on Linux (H274). The native installer puts each version at
 * `~/.local/share/claude/versions/<version>`, and the link `~/.local/bin/claude` points to it. Another install can put
 * the program at a path that ends in `/claude`.
 */
const CLAUDE_PROGRAM = /\/claude(?:\/versions\/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?$/;

/**
 * This function tells if the path of a program is a path of Claude Code (H274): it ends in `/claude`, or in
 * `/claude/versions/<version>`, for example `/home/me/.local/share/claude/versions/2.1.312`.
 */
export function isClaudeProgram(path: string): boolean {
  return CLAUDE_PROGRAM.test(path);
}

/**
 * The resolver of `resources.peer`. Each call reads the TCP tables one time. The walk uses the process snapshot of the
 * daemon, and one fresh read of the processes for a peer that is younger than the snapshot.
 *
 * - The cache keeps the walk of each peer by its process ID and start. A new process snapshot removes the walks of ended peers.
 * - The cache keeps the session of each `claude.exe` until the next read of the session files.
 * - The attribution is as strong as "the same Windows user", not a security boundary. A process can choose its parent.
 */
export class PeerResolver {
  readonly #sources: PeerSources;
  readonly #chains = new Map<string, Chain>();
  /** The services of each peer, by its process ID and start (H266). */
  readonly #services = new Map<string, { readonly pid: number; readonly startedAt: number; readonly services: readonly PeerService[] }>();
  #snapshot: readonly ProcessLink[] | undefined;
  #sessionList: readonly SessionInfo[] | undefined;
  #sessionByPid = new Map<number, SessionInfo>();
  /** The `claude.exe` processes with no session file in the fresh read, until the next read of the session files. */
  #noSession = new Set<string>();

  constructor(sources: PeerSources) {
    this.#sources = sources;
  }

  /** The count of walks in the cache. */
  get cached(): number {
    return this.#chains.size;
  }

  /**
   * This function gives the peer of the loopback connection from the port `remotePort` to the port `localPort`. The site
   * sees these two ports. The client row of the connection has the local port `remotePort` and the remote port `localPort`.
   *
   * 1. It finds the client row in the IPv4 and the IPv6 table: loopback at the two ends, with a process. No row gives
   *    `NO_CONNECTION`. Rows of two processes also give `NO_CONNECTION`, because the call fails closed.
   * 2. It finds the peer process with its live start. A peer that ended gives `PEER_GONE`. On Linux, the row has the
   *    start of the process that held the socket (H273). A different live start shows a new process with the same
   *    process ID, so it also gives `PEER_GONE`. On Windows, the row has the time of the bind. A live start after the
   *    bind shows a new process.
   * 3. It walks up at most 16 parents to the nearest `claude.exe`. Each parent must start at or before its child.
   * 4. It gives the session of that `claude.exe` and the role of the session. Without a `claude.exe`, the peer is anonymous.
   *
   * A platform with no read of the TCP processes gives `NOT_SUPPORTED`. Windows and Linux (H272) have this read.
   */
  resolve(input: PeerInput): Peer {
    const read = this.#sources.tcpEndpoints;
    if (read === undefined) throw new PeerError("not-supported", "This platform gives no process for a TCP connection, so headroom finds no peer");
    const owner = ownerOf(read(input.remotePort, input.localPort), input);
    const pid = owner.pid;
    const snapshot = this.#sources.processes();
    if (snapshot !== this.#snapshot) {
      this.#prune(snapshot);
      this.#snapshot = snapshot;
    }
    const verify = this.#sources.processStart;
    // The live start comes after the read of the socket, so it shows if the holder still runs (H273).
    const start = peerStart(owner, verify?.(pid), verify !== undefined);
    const key = start === undefined ? undefined : `${pid}@${start}`;
    let chain = key === undefined ? undefined : this.#chains.get(key);
    if (chain === undefined) {
      chain = this.#walk(pid, start, verify !== undefined, snapshot);
      if (key !== undefined) this.#remember(key, chain);
    }
    const answer = this.#answer(chain);
    const services = this.#servicesOf(chain);
    return services.length === 0 ? answer : { ...answer, services };
  }

  /**
   * This function gives the Windows services of the peer and of its parent (H266). The cache keeps them by the process ID
   * and the start of the peer, until a new snapshot has no such process.
   */
  #servicesOf(chain: Chain): readonly PeerService[] {
    const read = this.#sources.servicesOfProcess;
    if (read === undefined) return [];
    const key = `${chain.pid}@${chain.startedAt}`;
    const known = chain.startedAt === undefined ? undefined : this.#services.get(key);
    if (known !== undefined) return known.services;
    let services: PeerService[];
    try {
      services = read(chain.pid).map((service) => ({ ...service, process: "peer" as const }));
      if (chain.parent !== undefined) services.push(...read(chain.parent).map((service) => ({ ...service, process: "parent" as const })));
    } catch {
      // A failed read gives no service, so a caller that trusts a service fails closed. The cache keeps no failure.
      return [];
    }
    if (chain.startedAt !== undefined) {
      if (this.#services.size >= MAX_CHAINS) {
        const oldest = this.#services.keys().next();
        if (oldest.done !== true) this.#services.delete(oldest.value);
      }
      this.#services.set(key, { pid: chain.pid, startedAt: chain.startedAt, services });
    }
    return services;
  }

  /** This function walks from the peer up to the nearest `claude.exe`. */
  #walk(pid: number, start: number | undefined, verified: boolean, snapshot: readonly ProcessLink[]): Chain {
    // A verified start that is unknown shows a process that ended or is protected. Only a fresh read can find it.
    let list: readonly ProcessLink[] = snapshot;
    let peer = verified && start === undefined ? undefined : find(list, pid, start);
    if (peer === undefined) {
      list = this.#sources.freshProcesses();
      peer = find(list, pid, start);
    }
    if (peer === undefined) throw new PeerError("ended-before-walk", `The process ${pid} of the connection ended before the walk`);
    const byPid = new Map(list.map((info) => [info.pid, info]));
    const up = byPid.get(peer.ppid);
    const parent = up !== undefined && startedFirst(up, peer) ? up.pid : undefined;
    const via = [peer.pid];
    let at = peer;
    let claude = this.#isClaude(peer) ? peer : undefined;
    for (let depth = 0; claude === undefined && depth < PEER_MAX_DEPTH; depth++) {
      const parent = byPid.get(at.ppid);
      if (parent === undefined || !startedFirst(parent, at)) break;
      via.push(parent.pid);
      at = parent;
      if (this.#isClaude(at)) claude = at;
    }
    return {
      pid,
      startedAt: peer.startedAt,
      exe: peer.name,
      via: claude === undefined ? [pid] : via,
      claude: claude === undefined ? undefined : { pid: claude.pid, startedAt: claude.startedAt },
      parent,
    };
  }

  /**
   * This function tells if a process is Claude Code. The name `claude.exe`, or `claude` on Linux, shows it. On Linux, the
   * path of the program also shows it (H274). A process from the path `.../claude/versions/2.1.312` has the name `2.1.312`.
   *
   * - A name that looks like a version does not count alone, because each program can have such a name.
   * - The read of the path comes after the read of the process list. Thus the process must still have the start of the
   *   list after the read of the path (H273). Otherwise the path can be of a new process with the same process ID.
   */
  #isClaude(info: ProcessLink): boolean {
    if (programName(info.name) === "claude") return true;
    const path = this.#sources.programPath?.(info.pid);
    if (path === undefined || !isClaudeProgram(path)) return false;
    const verify = this.#sources.processStart;
    if (verify === undefined) return true;
    const live = verify(info.pid);
    return live !== undefined && info.startedAt !== undefined && sameStart(live, info.startedAt);
  }

  /** This function gives the answer of a walk, with the session and the role of a live `claude.exe`. */
  #answer(chain: Chain): Peer {
    const claude = chain.claude;
    if (claude === undefined || !this.#alive(claude)) return { pid: chain.pid, exe: chain.exe, via: [chain.pid] };
    const peer: Peer = { pid: chain.pid, exe: chain.exe, via: [...chain.via] };
    const session = this.#sessionOf(claude);
    if (session === undefined) return { ...peer, noSessionFile: true };
    const role = roleOf(session, this.#sources.roles());
    const unknown = this.#sources.rolesState?.() === "roles unknown";
    return {
      ...peer,
      ...(session.sessionId === "" ? {} : { sessionId: session.sessionId }),
      session: session.name,
      ...(role === undefined ? {} : { role }),
      ...(unknown ? { rolesUnknown: true as const } : {}),
    };
  }

  /** This function tells if the `claude.exe` of a walk still runs, with the same start. Without a live start read, it counts as live. */
  #alive(claude: { readonly pid: number; readonly startedAt: number | undefined }): boolean {
    const verify = this.#sources.processStart;
    if (verify === undefined) return true;
    const start = verify(claude.pid);
    return start !== undefined && sameStart(start, claude.startedAt);
  }

  /** This function gives the session of a `claude.exe`: from the last read of the session files, then from a fresh read. */
  #sessionOf(claude: { readonly pid: number; readonly startedAt: number | undefined }): SessionInfo | undefined {
    const list = this.#sources.sessions();
    if (list !== this.#sessionList) {
      this.#sessionList = list;
      this.#sessionByPid = new Map(list.map((session) => [session.pid, session]));
      this.#noSession = new Set();
    }
    const known = this.#sessionByPid.get(claude.pid);
    if (known !== undefined && sameStart(known.startedAt, claude.startedAt)) return known;
    const key = `${claude.pid}@${claude.startedAt}`;
    if (this.#noSession.has(key)) return undefined;
    const fresh = this.#sources.freshSessions().find((session) => session.pid === claude.pid && sameStart(session.startedAt, claude.startedAt));
    if (fresh === undefined) this.#noSession.add(key);
    else this.#sessionByPid.set(claude.pid, fresh);
    return fresh;
  }

  /** This function keeps a walk. A full cache removes its oldest walk. */
  #remember(key: string, chain: Chain): void {
    if (this.#chains.size >= MAX_CHAINS) {
      const oldest = this.#chains.keys().next();
      if (oldest.done !== true) this.#chains.delete(oldest.value);
    }
    this.#chains.set(key, chain);
  }

  /** This function removes the walks of the peers that are not in a new process snapshot. */
  #prune(snapshot: readonly ProcessLink[]): void {
    if (this.#chains.size === 0 && this.#services.size === 0) return;
    const live = new Map(snapshot.map((info) => [info.pid, info.startedAt]));
    for (const [key, chain] of this.#chains) {
      if (!live.has(chain.pid) || !sameStart(live.get(chain.pid), chain.startedAt)) this.#chains.delete(key);
    }
    for (const [key, entry] of this.#services) {
      if (!live.has(entry.pid) || !sameStart(live.get(entry.pid), entry.startedAt)) this.#services.delete(key);
    }
  }
}

/** The process of the client row of a connection, with its start while it held the socket (H273). */
interface Owner {
  readonly pid: number;
  /** The start from the row: a number, `null` for a holder that ended during the read, or `undefined` for a row with no start. */
  readonly startedAt: number | null | undefined;
  /** The first bind of a socket of the holder, or `undefined` for a row with no such time. */
  readonly boundAt: number | undefined;
}

/**
 * The most time that the start of a holder can be after its bind. Windows reads the two times from clocks that can differ by
 * one tick of 15.6 ms.
 */
const BIND_MARGIN_MS = 20;

/**
 * This function gives the process of the client row of a connection, or an error that fails closed. Two rows of one
 * process with different starts give the start `null`.
 */
function ownerOf(rows: readonly TcpEndpoints[], input: PeerInput): Owner {
  const owners = new Map<number, number | null | undefined>();
  let boundAt: number | undefined;
  for (const row of rows) {
    if (row.pid === 0 || row.state === "listen" || !isLoopback(row.localAddress) || !isLoopback(row.remoteAddress)) continue;
    const start = row.startedAt;
    owners.set(row.pid, !owners.has(row.pid) || owners.get(row.pid) === start ? start : null);
    if (row.boundAt !== undefined) boundAt = Math.min(boundAt ?? row.boundAt, row.boundAt);
  }
  const [owner] = owners;
  if (owner === undefined) throw new PeerError("no-row", `No loopback connection from the port ${input.remotePort} to the port ${input.localPort} has a process`);
  if (owners.size > 1) throw new PeerError("two-holders", `The processes ${[...owners.keys()].join(", ")} each hold a connection from the port ${input.remotePort} to the port ${input.localPort}`);
  return { pid: owner[0], startedAt: owner[1], boundAt };
}

/**
 * This function gives the start of the peer (H273). A row with no start, as on Windows, takes the live start.
 *
 * - A row of Windows has the time of the bind. A live process that started after the bind did not make the socket. The
 *   holder ended, and the new process has its process ID.
 * - A row with a start names the process that held the socket. The live start must be equal to it.
 * - A different live start, or no live start, shows that the holder ended. A new process can have its process ID.
 * - A holder that ended during the read of the socket has the start `null`. Each of these cases gives `PEER_GONE`.
 */
function peerStart(owner: Owner, live: number | undefined, verified: boolean): number | undefined {
  if (owner.startedAt === undefined) {
    if (owner.boundAt !== undefined && live !== undefined && live > owner.boundAt + BIND_MARGIN_MS) {
      throw new PeerError("new-process", `The process ${owner.pid} started after the bind of the socket, so the holder of the connection ended. A new process has the process ID ${owner.pid}`);
    }
    return live;
  }
  if (owner.startedAt === null) {
    throw new PeerError("ended-during-read", `The process ${owner.pid} of the connection ended, or closed the socket, during the read of the socket`);
  }
  if (verified && live === undefined) throw new PeerError("ended-before-walk", `The process ${owner.pid} of the connection ended after the read of the socket`);
  if (verified && !sameStart(live, owner.startedAt)) {
    throw new PeerError("new-process", `The process ${owner.pid} of the connection ended after the read of the socket. A new process has the process ID ${owner.pid}`);
  }
  return owner.startedAt;
}
