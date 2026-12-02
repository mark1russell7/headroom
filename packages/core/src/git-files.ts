/**
 * The reads of git data from the files of git, with no git process (h245, part 3).
 *
 * A scan of the worktrees started `git worktree list`, `git rev-list` and `git status` for the trees. Each git command on
 * Windows starts 2 or 3 processes, and each start leaks kernel memory. This module reads the same facts from the files:
 *
 * - The linked worktrees of a repository: the folders in `.git/worktrees`, with their `gitdir`, `HEAD` and `locked` files.
 * - The refs: the loose ref files and `packed-refs`.
 * - The commits: the loose objects and the pack files, with their deltas, through `node:zlib`.
 * - The commits on no remote: a walk of the commits from the remote refs, with a limit.
 * - A clean tree: the index, its cache tree, the data of each tracked file, and the `.gitignore` rules.
 *
 * Each read gives a fact only when it is sure. Otherwise it gives `null`, and the scan asks git. For example, a file with
 * other data than the index can have the same content, so the read gives `null` and `git status` decides.
 *
 * The temporary reason of this module (tenet 3): `@procedures/git` and `@mark1russell7/files` have no reader of git files
 * and no `.gitignore` matcher yet. The end: these readers move to those homes, and headroom imports them.
 */

import { constants, inflateSync } from "node:zlib";
import { dirname, isAbsolute, join } from "node:path";

/** The data of one file that the index of git also holds. */
export interface GitFileStat {
  readonly kind: "dir" | "file" | "link";
  readonly size: number;
  /** The time of the last change of the content, in ns. */
  readonly mtimeNs: bigint;
  /**
   * The `ctime` of git: the time of creation on Windows (Git for Windows), and the time of the last change of the data on
   * other systems. In ns.
   */
  readonly ctimeNs: bigint;
}

/** The access to the files that the reads use. The tests can replace it. */
export interface GitFileAccess {
  entries(path: string): readonly { readonly name: string; readonly kind: "dir" | "file" | "link" }[] | null;
  readText(path: string): string | null;
  /** This function gives at most `length` bytes of a file from `position`, or `null` when it cannot read the file. */
  readAt(path: string, position: number, length: number): Uint8Array | null;
  fileStat(path: string): GitFileStat | null;
}

/** One linked worktree, as `git worktree list --porcelain` gives it. */
export interface GitWorktreeEntry {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

/** One object of git. */
interface GitObject {
  readonly type: "commit" | "tree" | "blob" | "tag";
  readonly body: Buffer;
}

/** The most commits that one walk of the remote history reads: 5,000. Past it, the walk gives `null` and git counts. */
export const REMOTE_WALK_MAX = 5000;

/** The deepest chain of deltas that the reader follows. */
const DELTA_DEPTH_MAX = 64;

const OBJECT_TYPES = [null, "commit", "tree", "blob", "tag", null, "ofs-delta", "ref-delta"] as const;

/** This function tells if a path is absolute, also a Windows path with a drive on another system. */
function absolute(path: string): boolean {
  return isAbsolute(path) || /^[a-z]:[\\/]/i.test(path);
}

/** This function gives all the bytes of a small file, or `null`. */
function readAll(files: GitFileAccess, path: string): Buffer | null {
  const stat = files.fileStat(path);
  if (stat === null || stat.kind !== "file") return null;
  const bytes = files.readAt(path, 0, stat.size);
  return bytes === null || bytes.length !== stat.size ? null : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
}

/** This function gives the text of a small git file without the white space at its ends, or `null`. */
function readTrim(files: GitFileAccess, path: string): string | null {
  const text = files.readText(path);
  return text === null ? null : text.trim();
}

/** The reads of one repository: its common git folder, its refs and its objects. One scan keeps one for each repository. */
export class GitRepoFiles {
  readonly #files: GitFileAccess;
  readonly #packs: { idx: string; pack: string; fanout: Buffer | null; hashLength: number }[] | null;
  readonly #objectDirs: string[];
  #packed: Map<string, string> | null = null;
  #remoteSet: Set<string> | null = null;
  #remoteComplete = false;

  /** The common git folder: the `.git` folder of the main checkout. */
  readonly common: string;

  // Node strips the types of a .ts file, and it cannot run a parameter property. Thus the fields are set here.
  constructor(common: string, files: GitFileAccess) {
    this.common = common;
    this.#files = files;
    this.#objectDirs = [join(common, "objects")];
    const alternates = files.readText(join(common, "objects", "info", "alternates"));
    for (const line of (alternates ?? "").replace(/\r/g, "").split("\n")) {
      const path = line.trim();
      if (path === "" || path.startsWith("#")) continue;
      this.#objectDirs.push(absolute(path) ? path : join(common, "objects", path));
    }
    const packs: { idx: string; pack: string; fanout: Buffer | null; hashLength: number }[] = [];
    let readable = true;
    for (const dir of this.#objectDirs) {
      const entries = files.entries(join(dir, "pack"));
      if (entries === null) {
        // A missing pack folder holds no pack. A folder that the reader cannot list makes each missing object unknown.
        if (files.fileStat(join(dir, "pack")) !== null) readable = false;
        continue;
      }
      for (const entry of entries) {
        if (entry.kind !== "file" || !entry.name.endsWith(".idx")) continue;
        const idx = join(dir, "pack", entry.name);
        packs.push({ idx, pack: `${idx.slice(0, -4)}.pack`, fanout: null, hashLength: 20 });
      }
    }
    this.#packs = readable ? packs : null;
  }

  /** This function gives the commit of a ref, for example `refs/heads/main`, from its loose file or `packed-refs`. */
  ref(name: string): string | null {
    const loose = readTrim(this.#files, join(this.common, ...name.split("/")));
    if (loose !== null && loose !== "") return loose.startsWith("ref:") ? this.ref(loose.slice(4).trim()) : loose;
    return this.packedRefs().get(name) ?? null;
  }

  /** This function gives the refs of `packed-refs`, by name. */
  packedRefs(): Map<string, string> {
    if (this.#packed !== null) return this.#packed;
    const map = new Map<string, string>();
    for (const line of (this.#files.readText(join(this.common, "packed-refs")) ?? "").replace(/\r/g, "").split("\n")) {
      if (line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space > 0) map.set(line.slice(space + 1), line.slice(0, space));
    }
    this.#packed = map;
    return map;
  }

  /** This function gives the commits of the remote refs (`refs/remotes`), loose and packed. */
  remoteTips(): Set<string> {
    const tips = new Set<string>();
    for (const [name, commit] of this.packedRefs()) if (name.startsWith("refs/remotes/")) tips.add(commit);
    const stack = [join(this.common, "refs", "remotes")];
    while (stack.length > 0) {
      const folder = stack.pop() as string;
      for (const entry of this.#files.entries(folder) ?? []) {
        const path = join(folder, entry.name);
        if (entry.kind === "dir") stack.push(path);
        else if (entry.kind === "file") {
          const text = readTrim(this.#files, path);
          // A symbolic ref, for example `refs/remotes/origin/HEAD`, names another remote ref.
          if (text !== null && /^[0-9a-f]{40,64}$/.test(text)) tips.add(text);
        }
      }
    }
    return tips;
  }

  /** This function gives an object, or `null` when the reader cannot find it or read it. */
  object(id: string, depth = 0): GitObject | null {
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(id) || depth > DELTA_DEPTH_MAX) return null;
    for (const dir of this.#objectDirs) {
      const raw = readAll(this.#files, join(dir, id.slice(0, 2), id.slice(2)));
      if (raw === null) continue;
      try {
        const data = inflateSync(raw);
        const zero = data.indexOf(0);
        const [type, size] = data.subarray(0, zero).toString("latin1").split(" ");
        if (type !== "commit" && type !== "tree" && type !== "blob" && type !== "tag") return null;
        const body = data.subarray(zero + 1);
        return body.length === Number(size) ? { type, body } : null;
      } catch {
        return null;
      }
    }
    if (this.#packs === null) return null;
    for (const pack of this.#packs) {
      const offset = this.#offsetIn(pack, id);
      if (offset === undefined) return null;
      if (offset !== null) return this.#fromPack(pack.pack, offset, pack, depth);
    }
    return null;
  }

  /** This function gives the offset of an object in a pack. It gives `null` when the pack does not hold it, and `undefined` when the index is not readable. */
  #offsetIn(pack: { idx: string; fanout: Buffer | null; hashLength: number }, id: string): number | null | undefined {
    const files = this.#files;
    if (pack.fanout === null) {
      const head = files.readAt(pack.idx, 0, 8 + 1024);
      if (head === null || head.length !== 1032) return undefined;
      const bytes = Buffer.from(head.buffer, head.byteOffset, head.length);
      // Only the index version 2 has this magic number. The reader does not read version 1.
      if (bytes.readUInt32BE(0) !== 0xff744f63 || bytes.readUInt32BE(4) !== 2) return undefined;
      pack.fanout = bytes.subarray(8);
    }
    const hashLength = id.length / 2;
    pack.hashLength = hashLength;
    const target = Buffer.from(id, "hex");
    const first = target[0] as number;
    const count = pack.fanout.readUInt32BE(255 * 4);
    let low = first === 0 ? 0 : pack.fanout.readUInt32BE((first - 1) * 4);
    let high = pack.fanout.readUInt32BE(first * 4);
    const names = 8 + 1024;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const name = files.readAt(pack.idx, names + middle * hashLength, hashLength);
      if (name === null || name.length !== hashLength) return undefined;
      const order = Buffer.compare(Buffer.from(name.buffer, name.byteOffset, name.length), target);
      if (order === 0) {
        const offsets = names + count * hashLength + count * 4;
        const small = files.readAt(pack.idx, offsets + middle * 4, 4);
        if (small === null || small.length !== 4) return undefined;
        const value = Buffer.from(small.buffer, small.byteOffset, 4).readUInt32BE(0);
        if ((value & 0x8000_0000) === 0) return value;
        const large = files.readAt(pack.idx, offsets + count * 4 + (value & 0x7fff_ffff) * 8, 8);
        if (large === null || large.length !== 8) return undefined;
        return Number(Buffer.from(large.buffer, large.byteOffset, 8).readBigUInt64BE(0));
      }
      if (order < 0) low = middle + 1;
      else high = middle;
    }
    return null;
  }

  /** This function reads the object at an offset of a pack, and applies its deltas. */
  #fromPack(path: string, offset: number, pack: { idx: string; fanout: Buffer | null; hashLength: number }, depth: number): GitObject | null {
    if (depth > DELTA_DEPTH_MAX) return null;
    const head = this.#files.readAt(path, offset, 32 + pack.hashLength);
    if (head === null || head.length < 2) return null;
    let at = 0;
    let byte = head[at++] as number;
    const kind = OBJECT_TYPES[(byte >> 4) & 7] ?? null;
    let size = byte & 15;
    let shift = 4;
    while ((byte & 0x80) !== 0 && at < head.length) {
      byte = head[at++] as number;
      size += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    }
    if (kind === null) return null;
    let base: GitObject | null = null;
    if (kind === "ofs-delta") {
      byte = head[at++] as number;
      let back = byte & 0x7f;
      while ((byte & 0x80) !== 0 && at < head.length) {
        byte = head[at++] as number;
        back = (back + 1) * 128 + (byte & 0x7f);
      }
      base = this.#fromPack(path, offset - back, pack, depth + 1);
    } else if (kind === "ref-delta") {
      const id = Buffer.from(head.subarray(at, at + pack.hashLength)).toString("hex");
      at += pack.hashLength;
      base = this.object(id, depth + 1);
    }
    // The deflate data of an object is at most a little longer than the object: 5 bytes for each block of 16 KB, and 11 more.
    const room = size + Math.ceil(size / 16_384) * 5 + 64;
    const raw = this.#files.readAt(path, offset + at, room);
    if (raw === null) return null;
    let data: Buffer;
    try {
      // The read can hold the bytes of the next object after the end of this one. zlib stops at the end of the stream.
      data = inflateSync(raw, { finishFlush: constants.Z_SYNC_FLUSH });
    } catch {
      return null;
    }
    if (data.length !== size) return null;
    if (kind !== "ofs-delta" && kind !== "ref-delta") return { type: kind, body: data };
    if (base === null) return null;
    const body = applyDelta(base.body, data);
    return body === null ? null : { type: base.type, body };
  }

  /** This function gives the tree and the parents of a commit, or `null`. */
  commit(id: string): { tree: string; parents: string[] } | null {
    const object = this.object(id);
    if (object === null || object.type !== "commit") return null;
    const end = object.body.indexOf("\n\n");
    const header = object.body.subarray(0, end < 0 ? object.body.length : end).toString("latin1");
    let tree: string | null = null;
    const parents: string[] = [];
    for (const line of header.split("\n")) {
      if (line.startsWith("tree ")) tree = line.slice(5).trim();
      else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
    }
    return tree === null ? null : { tree, parents };
  }

  /**
   * This function walks the history of the remote refs, and gives each commit in it. It stops after `REMOTE_WALK_MAX`
   * commits. `complete` is false when the walk stopped, or when a commit was not readable: then the set is only a part.
   */
  remoteHistory(): { set: ReadonlySet<string>; complete: boolean } {
    if (this.#remoteSet !== null) return { set: this.#remoteSet, complete: this.#remoteComplete };
    const set = new Set<string>();
    // Replace refs and grafts change the parents that git reads. The reader does not apply them, so git counts.
    const replaced =
      (this.#files.entries(join(this.common, "refs", "replace"))?.length ?? 0) > 0 ||
      [...this.packedRefs().keys()].some((name) => name.startsWith("refs/replace/")) ||
      this.#files.fileStat(join(this.common, "info", "grafts")) !== null;
    if (replaced) {
      this.#remoteSet = set;
      this.#remoteComplete = false;
      return { set, complete: false };
    }
    const queue = [...this.remoteTips()];
    let complete = true;
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (set.has(id)) continue;
      if (set.size >= REMOTE_WALK_MAX) {
        complete = false;
        break;
      }
      const commit = this.commit(id);
      if (commit === null) {
        complete = false;
        continue;
      }
      set.add(id);
      for (const parent of commit.parents) if (!set.has(parent)) queue.push(parent);
    }
    this.#remoteSet = set;
    this.#remoteComplete = complete;
    return { set, complete };
  }

  /**
   * This function counts the commits that a commit reaches and that are on no remote, as
   * `git rev-list --count <commit> --not --remotes` does. It gives `null` when it is not sure.
   */
  unpushed(head: string): number | null {
    const { set, complete } = this.remoteHistory();
    // A commit in the remote history reaches only commits in it.
    if (set.has(head)) return 0;
    if (!complete) return null;
    const seen = new Set<string>();
    const stack = [head];
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (seen.has(id) || set.has(id)) continue;
      if (seen.size >= REMOTE_WALK_MAX) return null;
      const commit = this.commit(id);
      if (commit === null) return null;
      seen.add(id);
      stack.push(...commit.parents);
    }
    return seen.size;
  }
}

/** This function applies a delta of a pack to its base object, or gives `null` when the delta is not valid. */
export function applyDelta(base: Buffer, delta: Buffer): Buffer | null {
  let at = 0;
  const size = (): number => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = delta[at++] ?? 0;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while ((byte & 0x80) !== 0 && at < delta.length);
    return value;
  };
  if (size() !== base.length) return null;
  const out = Buffer.alloc(size());
  let written = 0;
  while (at < delta.length) {
    const op = delta[at++] as number;
    if ((op & 0x80) !== 0) {
      let offset = 0;
      let length = 0;
      for (let bit = 0; bit < 4; bit++) if ((op & (1 << bit)) !== 0) offset += (delta[at++] ?? 0) * 2 ** (8 * bit);
      for (let bit = 0; bit < 3; bit++) if ((op & (1 << (4 + bit))) !== 0) length += (delta[at++] ?? 0) * 2 ** (8 * bit);
      if (length === 0) length = 0x10000;
      if (offset + length > base.length || written + length > out.length) return null;
      base.copy(out, written, offset, offset + length);
      written += length;
    } else if (op !== 0) {
      if (at + op > delta.length || written + op > out.length) return null;
      delta.copy(out, written, at, at + op);
      at += op;
      written += op;
    } else return null;
  }
  return written === out.length ? out : null;
}

/** This function resolves a path from a git file: relative paths are relative to `folder`. */
function fromFolder(folder: string, target: string): string {
  return absolute(target) ? target : join(folder, target);
}

/** This function gives the commit and the branch of a `HEAD` file. */
function headOf(repo: GitRepoFiles, gitDir: string, files: GitFileAccess): { head: string | null; branch: string | null } | null {
  const text = readTrim(files, join(gitDir, "HEAD"));
  if (text === null || text === "") return null;
  if (!text.startsWith("ref:")) return { head: text, branch: null };
  const ref = text.slice(4).trim();
  // A new branch with no commit has no ref file: git gives no HEAD line.
  return { head: repo.ref(ref), branch: ref.replace(/^refs\/heads\//, "") };
}

/**
 * This function gives the worktrees of a main checkout from the files of git, as `git worktree list --porcelain` gives
 * them: the main checkout first. It gives `null` when it cannot read a file that it needs.
 */
export function worktreesFromFiles(main: string, repo: GitRepoFiles, files: GitFileAccess): GitWorktreeEntry[] | null {
  const mainHead = headOf(repo, repo.common, files);
  if (mainHead === null) return null;
  const list: GitWorktreeEntry[] = [{ path: main, ...mainHead, bare: false, locked: false, prunable: false }];
  const admin = join(repo.common, "worktrees");
  const entries = files.entries(admin);
  if (entries === null) return files.fileStat(admin) === null ? list : null;
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.kind !== "dir") continue;
    const folder = join(admin, entry.name);
    const locked = files.fileStat(join(folder, "locked")) !== null;
    const pointer = readTrim(files, join(folder, "gitdir"));
    if (pointer === null || pointer === "") {
      // git marks a tree with no gitdir file prunable, also a locked one. The path of the tree is not known.
      return null;
    }
    const dotGit = fromFolder(folder, pointer);
    const path = /[\\/]\.git$/.test(dotGit) ? dotGit.slice(0, -5) : dirname(dotGit);
    // git marks a tree prunable when its gitdir file points to a missing location, except a locked tree.
    const prunable = !locked && files.fileStat(dotGit) === null;
    const head = headOf(repo, folder, files);
    if (head === null) return null;
    list.push({ path, ...head, bare: false, locked, prunable });
  }
  return list;
}

/** One entry of the index of git. */
interface IndexEntry {
  readonly path: string;
  readonly ctimeS: number;
  readonly ctimeNs: number;
  readonly mtimeS: number;
  readonly mtimeNs: number;
  readonly mode: number;
  readonly size: number;
  readonly stage: number;
  readonly skipWorktree: boolean;
  readonly intentToAdd: boolean;
}

/** The parts of the index that the check of a clean tree uses. */
interface GitIndex {
  readonly entries: readonly IndexEntry[];
  /** The tree of the cache tree for the top folder, or `null` when the cache tree is not valid for it. */
  readonly rootTree: string | null;
  /** True when the index has an extension that the reader does not know as safe, for example a split index. */
  readonly unsure: boolean;
}

/** The extensions of the index that change no fact of the check. */
const SAFE_EXTENSIONS: ReadonlySet<string> = new Set(["TREE", "REUC", "UNTR", "FSMN", "EOIE", "IEOT"]);

/** This function reads the index of git, versions 2, 3 and 4, or gives `null` when it is not valid. */
export function parseIndex(data: Buffer, hashLength = 20): GitIndex | null {
  if (data.length < 12 + hashLength || data.toString("latin1", 0, 4) !== "DIRC") return null;
  const version = data.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const count = data.readUInt32BE(8);
  const end = data.length - hashLength;
  const entries: IndexEntry[] = [];
  let at = 12;
  let previous = "";
  for (let index = 0; index < count; index++) {
    const start = at;
    if (at + 40 + hashLength + 2 > end) return null;
    const flags = data.readUInt16BE(at + 40 + hashLength);
    at += 40 + hashLength + 2;
    let extended = 0;
    if ((flags & 0x4000) !== 0) {
      if (version < 3) return null;
      extended = data.readUInt16BE(at);
      at += 2;
    }
    let path: string;
    if (version === 4) {
      let strip = 0;
      let byte: number;
      do {
        byte = data[at++] ?? 0;
        strip = (strip << 7) | (byte & 0x7f);
        if ((byte & 0x80) !== 0) strip += 1;
      } while ((byte & 0x80) !== 0);
      const zero = data.indexOf(0, at);
      if (zero < 0 || strip > previous.length) return null;
      path = previous.slice(0, previous.length - strip) + data.toString("utf8", at, zero);
      at = zero + 1;
    } else {
      const zero = data.indexOf(0, at);
      if (zero < 0) return null;
      path = data.toString("utf8", at, zero);
      // The entries of versions 2 and 3 end with 1 to 8 zero bytes, to a multiple of 8 bytes.
      at = start + Math.ceil((zero + 1 - start) / 8) * 8;
    }
    previous = path;
    entries.push({
      path,
      ctimeS: data.readUInt32BE(start),
      ctimeNs: data.readUInt32BE(start + 4),
      mtimeS: data.readUInt32BE(start + 8),
      mtimeNs: data.readUInt32BE(start + 12),
      mode: data.readUInt32BE(start + 24),
      size: data.readUInt32BE(start + 36),
      stage: (flags >> 12) & 3,
      skipWorktree: (extended & 0x4000) !== 0,
      intentToAdd: (extended & 0x2000) !== 0,
    });
  }
  let rootTree: string | null = null;
  let unsure = false;
  while (at + 8 <= end) {
    const signature = data.toString("latin1", at, at + 4);
    const size = data.readUInt32BE(at + 4);
    const body = data.subarray(at + 8, at + 8 + size);
    if (!SAFE_EXTENSIONS.has(signature)) unsure = true;
    if (signature === "TREE") {
      // The first entry is the top folder: an empty path, the count of entries, a space, the count of subtrees, a newline.
      const zero = body.indexOf(0);
      const newline = body.indexOf(10, zero);
      const [entryCount] = body.toString("latin1", zero + 1, newline).split(" ");
      if (zero === 0 && Number(entryCount) >= 0) rootTree = body.toString("hex", newline + 1, newline + 1 + hashLength);
    }
    at += 8 + size;
  }
  return { entries, rootTree, unsure };
}

/** One compiled rule of a `.gitignore` file. */
export interface IgnoreRule {
  readonly regex: RegExp;
  readonly negate: boolean;
  readonly dirOnly: boolean;
  /** True when the rule matches the whole path from its folder. False when it matches the last part of the path. */
  readonly anchored: boolean;
  /** The folder of the `.gitignore` file, relative to the top of the tree, with no slash at the end. */
  readonly base: string;
}

/**
 * This function compiles the rules of one `.gitignore` text. It gives `null` for a rule that it cannot read with
 * certainty, for example a POSIX class `[[:alpha:]]`. The caller then gives no fact.
 */
export function compileIgnore(text: string, base: string): IgnoreRule[] | null {
  const rules: IgnoreRule[] = [];
  for (let line of text.replace(/\r/g, "").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    // Trailing spaces are not part of the rule, unless a backslash escapes them.
    line = line.replace(/(?<!\\)\s+$/, "");
    if (line === "") continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const source = globSource(line);
    if (source === null) return null;
    rules.push({ regex: new RegExp(`^${source}$`), negate, dirOnly, anchored, base });
  }
  return rules;
}

/** This function translates one glob of git (wildmatch with the path flag) to the source of a regular expression, or `null`. */
function globSource(glob: string): string | null {
  let out = "";
  let at = 0;
  while (at < glob.length) {
    const char = glob[at] as string;
    if (char === "\\") {
      const next = glob[at + 1];
      if (next === undefined) return null;
      out += escapeRegex(next);
      at += 2;
      continue;
    }
    if (char === "*") {
      let stars = 1;
      while (glob[at + stars] === "*") stars += 1;
      const before = at === 0 || glob[at - 1] === "/";
      const after = at + stars === glob.length || glob[at + stars] === "/";
      if (stars >= 2 && before && after) {
        // `**/` at the start or in the middle matches no folder or many folders. `/**` at the end matches all inside.
        if (at + stars === glob.length) out += ".*";
        else {
          out += "(?:.*/)?";
          at += 1;
        }
      } else out += "[^/]*";
      at += stars;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      at += 1;
      continue;
    }
    if (char === "[") {
      let end = at + 1;
      if (glob[end] === "!" || glob[end] === "^") end += 1;
      if (glob[end] === "]") end += 1;
      while (end < glob.length && glob[end] !== "]") end += 1;
      if (end >= glob.length) return null;
      let body = glob.slice(at + 1, end);
      if (body.includes("[:") || body.includes("\\")) return null;
      let negate = false;
      if (body.startsWith("!") || body.startsWith("^")) {
        negate = true;
        body = body.slice(1);
      }
      const escaped = body.replace(/[\]\\^]/g, (match) => `\\${match}`);
      out += negate ? `(?!/)[^${escaped}]` : `(?!/)[${escaped}]`;
      at = end + 1;
      continue;
    }
    out += escapeRegex(char);
    at += 1;
  }
  return out;
}

/** This function escapes a character for a regular expression. */
function escapeRegex(char: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(char) ? `\\${char}` : char;
}

/** This function tells if the last rule that matches a path ignores it. The rules are in the order of precedence: the last rule wins. */
export function isIgnored(path: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  let result = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base !== "" && !path.startsWith(`${rule.base}/`)) continue;
    const relative = rule.base === "" ? path : path.slice(rule.base.length + 1);
    const subject = rule.anchored ? relative : relative.slice(relative.lastIndexOf("/") + 1);
    if (rule.regex.test(subject)) result = !rule.negate;
  }
  return result;
}

/** This function tells if the data of a file are the data that the index holds for it. */
function sameStat(entry: IndexEntry, stat: GitFileStat): boolean {
  const seconds = (ns: bigint): number => Number((ns / 1_000_000_000n) & 0xffff_ffffn);
  const nanos = (ns: bigint): number => Number(ns % 1_000_000_000n);
  if (stat.kind !== "file" || stat.size % 2 ** 32 !== entry.size) return false;
  if (seconds(stat.mtimeNs) !== entry.mtimeS || seconds(stat.ctimeNs) !== entry.ctimeS) return false;
  // A git with no nanoseconds writes 0, and then compares only the seconds.
  if (entry.mtimeNs !== 0 && nanos(stat.mtimeNs) !== entry.mtimeNs) return false;
  if (entry.ctimeNs !== 0 && nanos(stat.ctimeNs) !== entry.ctimeNs) return false;
  return true;
}

/**
 * This function tells if a linked tree is clean, as `git status --porcelain --untracked-files=normal` gives no line. It
 * gives `false` when it is sure of a change, and `null` when it is not sure. Then git status decides.
 *
 * The tree is clean when each of these is true:
 *
 * - The cache tree of the index is valid for the top folder, and it is the tree of the commit of HEAD. Thus the index has
 *   no staged change.
 * - Each tracked file has the data of the index: the size, the time of change and the `ctime`. git then also reads no file.
 * - The index is older than each tracked file, so no file has a change in the same instant as the index ("racy git").
 * - Each other file outside `.git` is ignored by a rule of `.gitignore` or `info/exclude`.
 */
export function cleanFromFiles(tree: string, repo: GitRepoFiles, files: GitFileAccess): boolean | null {
  const pointer = readTrim(files, join(tree, ".git"));
  if (pointer === null || !pointer.startsWith("gitdir:")) return null;
  const gitDir = fromFolder(tree, pointer.slice(7).trim());
  const head = headOf(repo, gitDir, files)?.head ?? null;
  const commit = head === null ? null : repo.commit(head);
  if (head === null || commit === null) return null;
  const indexPath = join(gitDir, "index");
  const indexStat = files.fileStat(indexPath);
  const data = readAll(files, indexPath);
  const index = data === null ? null : parseIndex(data, head.length / 2);
  if (index === null || indexStat === null || index.unsure) return null;
  if (index.rootTree !== null && index.rootTree !== commit.tree) return false;
  if (index.rootTree === null) return null;
  const tracked = new Set<string>();
  for (const entry of index.entries) {
    tracked.add(entry.path);
    // A conflict, an entry of `git add -N`, a submodule, a link or a sparse folder: git status decides.
    if (entry.stage !== 0 || entry.intentToAdd || (entry.mode & 0o170000) !== 0o100000) return null;
    if (entry.skipWorktree) continue;
    const stat = files.fileStat(join(tree, ...entry.path.split("/")));
    if (stat === null) return false;
    if (!sameStat(entry, stat)) return null;
    const entryNs = BigInt(entry.mtimeS) * 1_000_000_000n + BigInt(entry.mtimeNs);
    if (entryNs >= indexStat.mtimeNs) return null;
  }
  const rules = compileIgnore(files.readText(join(repo.common, "info", "exclude")) ?? "", "");
  if (rules === null) return null;
  // Each folder adds the rules of its own `.gitignore` after the rules of the folders above it.
  const stack: { folder: string; relative: string; rules: IgnoreRule[] }[] = [{ folder: tree, relative: "", rules }];
  while (stack.length > 0) {
    const { folder, relative, rules: above } = stack.pop() as { folder: string; relative: string; rules: IgnoreRule[] };
    const entries = files.entries(folder);
    if (entries === null) return null;
    let here = above;
    if (entries.some((entry) => entry.name === ".gitignore" && entry.kind === "file")) {
      const own = compileIgnore(files.readText(join(folder, ".gitignore")) ?? "", relative);
      if (own === null) return null;
      here = [...above, ...own];
    }
    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (relative === "" && entry.name === ".git") continue;
      // A `.git` below the top is a repository in the tree: git status decides.
      if (entry.name === ".git") return null;
      if (entry.kind === "dir") {
        if (!isIgnored(path, true, here)) stack.push({ folder: join(folder, entry.name), relative: path, rules: here });
        continue;
      }
      if (tracked.has(path) || isIgnored(path, false, here)) continue;
      return null;
    }
  }
  return true;
}
