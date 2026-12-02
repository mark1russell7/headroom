/**
 * The backup of a worktree before its removal (wt-backup-before-removal).
 *
 * A tree can have commits that are on no remote, or changes that are not committed. Before the removal of such a tree,
 * headroom pushes a backup of it to the remote. Thus a removal loses no work, and it changes no branch. The rules:
 *
 * - Each removal gets a new backup ref: `refs/backup/wt-removal/<job>/<UTC stamp>`. `<job>` is the branch of the tree. The
 *   ref is outside `refs/heads`, so it starts no workflow and adds no branch.
 * - When the remote refuses that name space, the backup goes to the branch `backup/wt-removal/<job>-<stamp>`.
 * - The push has no force. A name that exists at the remote is a failure, and the tree stays.
 * - The commits that are on no remote go to the backup as they are. The backup commit has `HEAD` in its ancestry.
 * - The changes that are not committed become one snapshot commit on top of `HEAD`. A temporary index makes it
 *   (`GIT_INDEX_FILE`), so the index and the files of the tree do not change. The snapshot holds the changed tracked files
 *   and the untracked files. It does not hold the ignored files.
 * - A backup that holds a file that looks like a secret does not go to a public repository. An unknown visibility counts
 *   as public.
 * - The removal starts only when `git ls-remote` gives the ref at the commit of the backup.
 * - The backups stay. No step of headroom removes a backup.
 */

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitResult, WorktreeRunner } from "./worktrees.ts";

/** The visibility of the repository of a remote. `unknown` counts as `public`. */
export type RepoVisibility = "public" | "private" | "unknown";

/** The name space of the backup refs. It is outside `refs/heads`, so a push to it starts no workflow. */
export const BACKUP_REF_PREFIX = "refs/backup/wt-removal";

/** The name space of the fallback branches, for a remote that refuses {@link BACKUP_REF_PREFIX}. */
export const BACKUP_BRANCH_PREFIX = "refs/heads/backup/wt-removal";

/**
 * The patterns of the file names that look like a secret. A `*` matches each run of characters. The compare uses the last
 * part of the path and ignores the case.
 */
export const SECRET_FILE_PATTERNS: readonly string[] = [
  ".env",
  ".env.*",
  "*.env",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "*.ppk",
  "*.tfvars",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json",
  "credentials.*",
  "secrets.*",
  "secret.*",
  "service-account*.json",
  "token.json",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".htpasswd",
  ".dockercfg",
];

/** The patterns of the file names that look like a secret but are templates or public keys. They do not count. */
export const SECRET_FILE_EXCEPTIONS: readonly string[] = [".env.example", ".env.sample", ".env.template", "*.example", "*.sample", "*.template", "*.pub"];

/** The author and the committer of a snapshot commit. headroom makes the commit, so it signs with its own name. */
const SNAPSHOT_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "headroom",
  GIT_AUTHOR_EMAIL: "headroom@localhost",
  GIT_COMMITTER_NAME: "headroom",
  GIT_COMMITTER_EMAIL: "headroom@localhost",
};

/** The environment of a git command that talks to a remote. git asks for no password on the terminal: the daemon has no terminal. */
const NO_PROMPT: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: "0" };

/** The most characters of the job part of a backup name. */
const JOB_MAX = 80;

/** This function gives the UTC stamp of a backup name, for example `20261202T093500Z`. */
export function backupStamp(now: number): string {
  const iso = new Date(now).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/** This function removes each character of `chars` at the start and at the end of a text. It is a loop, not an expression. */
function trimChars(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start] as string)) start += 1;
  while (end > start && chars.includes(text[end - 1] as string)) end -= 1;
  return text.slice(start, end);
}

/**
 * This function gives a name that is safe as one part of a ref. Each run of characters other than letters, digits, `.`,
 * `_` and `-` becomes one `-`, also a `/`. Thus the job is one part, and two jobs cannot make a conflict of a folder and a
 * file. It also removes `..`, a `.` or `-` at the start and the end, and `.lock` at the end. An empty name gives `tree`.
 */
export function refPart(name: string): string {
  let part = name.slice(0, JOB_MAX * 2).replace(/[^A-Za-z0-9._-]+/g, "-");
  while (part.includes("..")) part = part.replace(/\.\./g, ".");
  part = trimChars(part, ".-");
  while (part.toLowerCase().endsWith(".lock")) part = trimChars(part.slice(0, -".lock".length), ".-");
  part = trimChars(part.slice(0, JOB_MAX), ".-");
  return part === "" ? "tree" : part;
}

/** This function gives the last part of a path. */
function lastPart(path: string): string {
  return trimChars(path, "/\\").split(/[\\/]/).pop() ?? path;
}

/** This function gives the job of a backup name: the branch of the tree, or `detached-<folder>` for a detached `HEAD`. */
export function jobName(branch: string | null, path: string): string {
  return branch !== null && branch !== "" ? refPart(branch) : `detached-${refPart(lastPart(path))}`;
}

/** One name for a backup. `fallback` is true for the branch that a remote gets when it refuses the name space of the refs. */
export interface BackupTarget {
  readonly ref: string;
  readonly fallback: boolean;
}

/** This function gives the two names of a backup, in their order: the backup ref first, then the fallback branch. */
export function backupTargets(job: string, stamp: string): readonly [BackupTarget, BackupTarget] {
  return [
    { ref: `${BACKUP_REF_PREFIX}/${job}/${stamp}`, fallback: false },
    { ref: `${BACKUP_BRANCH_PREFIX}/${job}-${stamp}`, fallback: true },
  ];
}

/**
 * The result of a push of a backup:
 * - `created`: the remote made the new ref.
 * - `exists`: the ref exists at the remote. headroom does not change it.
 * - `refused`: the remote refused the name. This is a refusal of the name space, for example by a hook or a rule.
 * - `failed`: the push failed for another reason, for example no connection.
 */
export type PushVerdict =
  | { readonly kind: "created" }
  | { readonly kind: "exists"; readonly detail: string }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "failed"; readonly detail: string };

/** The reasons of a remote that tell that the ref exists, not that the name space is refused. */
const EXISTS_REASON = /already exists|failed to lock|cannot lock|unable to lock|reference already|non-fast-forward|fetch first|stale info/i;

/** This function gives the last lines of a text of git, on one line. */
function lastLines(text: string): string {
  return text.replace(/\r/g, "").trim().split("\n").slice(-2).join(" ");
}

/**
 * This function reads the result of `git push --porcelain <remote> <commit>:<ref>`. A line of the output is
 * `<flag> TAB <from>:<to> TAB <summary>`. The flag `*` is a new ref. The flag `!` is a refusal.
 *
 * A `[remote rejected]` whose reason is not about a ref that exists is a refusal of the name space. A `[rejected]` of git
 * itself is a ref that exists. Each other flag tells that the ref existed at the remote.
 */
export function pushVerdict(result: GitResult, ref: string): PushVerdict {
  const line = result.stdout
    .replace(/\r/g, "")
    .split("\n")
    .find((each) => (each.split("\t")[1] ?? "").endsWith(`:${ref}`));
  if (line === undefined) return { kind: "failed", detail: lastLines(result.stderr) || `git push ended with code ${result.code}` };
  const [flag, , summary = ""] = line.split("\t");
  if (flag === "*" && result.code === 0) return { kind: "created" };
  if (flag === "!") {
    if (summary.startsWith("[remote rejected]") && !EXISTS_REASON.test(summary)) return { kind: "refused", detail: summary };
    return { kind: "exists", detail: summary };
  }
  if (flag === "*") return { kind: "failed", detail: lastLines(result.stderr) || `git push ended with code ${result.code}` };
  return { kind: "exists", detail: `the ref existed at the remote (${summary.trim() || `flag ${flag ?? ""}`})` };
}

/**
 * This function gives the next step after the push of one backup name: `verify` (read the ref back with `git ls-remote`),
 * `fallback` (push to the fallback branch) or `stop` (the tree stays). Only a refusal of the name space of the backup
 * refs goes to the fallback. A name that exists is a failure, also for the backup ref.
 */
export function backupChoice(verdict: PushVerdict, target: BackupTarget): "verify" | "fallback" | "stop" {
  if (verdict.kind === "created") return "verify";
  if (verdict.kind === "refused" && !target.fallback) return "fallback";
  return "stop";
}

/** This function gives the commit of a ref in the output of `git ls-remote`, or `null` when the output does not name the ref. */
export function remoteRefCommit(stdout: string, ref: string): string | null {
  for (const line of stdout.replace(/\r/g, "").split("\n")) {
    const [commit, name] = line.split("\t");
    if (name === ref && commit !== undefined && commit !== "") return commit;
  }
  return null;
}

/** This function gives the expression of a pattern of {@link SECRET_FILE_PATTERNS}: a `*` matches each run of characters. */
function patternExpression(pattern: string): RegExp {
  const pieces = pattern.toLowerCase().split("*").map((piece) => piece.replace(/[.+?^$()|[\]{}\\]/g, "\\$&"));
  return new RegExp(`^${pieces.join(".*")}$`);
}

/** This function tells if the name of a file looks like a secret: a pattern matches its last part, and no exception does. */
export function looksSecret(path: string, patterns: readonly string[] = SECRET_FILE_PATTERNS, exceptions: readonly string[] = SECRET_FILE_EXCEPTIONS): boolean {
  const name = lastPart(path).toLowerCase();
  const matches = (pattern: string): boolean => patternExpression(pattern).test(name);
  return patterns.some(matches) && !exceptions.some(matches);
}

/** This function gives the owner and the name of a GitHub repository from the URL of a remote, or `null` for another host. */
export function githubRepoOf(url: string): { readonly owner: string; readonly name: string } | null {
  const text = url.trim();
  const lower = text.toLowerCase();
  let rest: string | null = null;
  if (lower.startsWith("git@github.com:")) rest = text.slice("git@github.com:".length);
  for (const prefix of ["https://", "http://", "ssh://", "git://"]) {
    if (!lower.startsWith(prefix)) continue;
    const afterScheme = text.slice(prefix.length);
    const slash = afterScheme.indexOf("/");
    if (slash < 0) return null;
    const host = afterScheme.slice(0, slash).replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase();
    if (host === "github.com") rest = afterScheme.slice(slash + 1);
  }
  if (rest === null) return null;
  const parts = trimChars(rest, "/").split("/");
  if (parts.length !== 2) return null;
  const [owner = "", name = ""] = parts;
  const repo = name.toLowerCase().endsWith(".git") ? name.slice(0, -".git".length) : name;
  return /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo) ? { owner, name: repo } : null;
}

/**
 * This function gives the visibility of the repository of a remote URL from the GitHub CLI: `gh api repos/<owner>/<name>`.
 * It is the visibility of the runner of this computer. A URL of another host, no `gh`, or an error gives `unknown`.
 */
export function ghVisibility(url: string, env: NodeJS.ProcessEnv = process.env): Promise<RepoVisibility> {
  const repo = githubRepoOf(url);
  if (repo === null) return Promise.resolve("unknown");
  return new Promise((done) => {
    execFile(
      "gh",
      ["api", `repos/${repo.owner}/${repo.name}`, "--jq", ".visibility"],
      { env: { ...env, GH_PROMPT_DISABLED: "1" }, timeout: 20_000, windowsHide: true },
      (error, stdout) => {
        const value = String(stdout).trim();
        done(error === null && (value === "public" || value === "private") ? value : "unknown");
      },
    );
  });
}

/** The options of a backup. */
export interface BackupOptions {
  readonly runner: WorktreeRunner;
  /** The branch of the tree, without `refs/heads/`, or `null` for a detached `HEAD`. */
  readonly branch: string | null;
  /** True when the tree has changes that are not committed. Then the backup gets a snapshot commit. */
  readonly dirty: boolean;
  /** The time of the stamp of the backup name, in ms since the epoch. The default is the time of the call. */
  readonly now?: number | undefined;
  /** True: the backup only finds the remote, and pushes nothing. */
  readonly dryRun?: boolean | undefined;
}

/** A backup at a remote. */
export interface Backup {
  readonly remote: string;
  /** The full name of the ref at the remote. */
  readonly ref: string;
  /** The commit of the backup. */
  readonly commit: string;
  /** The `HEAD` of the tree at the time of the backup. */
  readonly head: string;
  /** The git tree of the snapshot commit, or `null` when the tree had no changes. Then `commit` is `head`. */
  readonly snapshot: string | null;
  /** True when the remote refused the name space of the backup refs, and the backup is a branch. */
  readonly fallback: boolean;
}

/** The result of a backup. */
export interface BackupResult {
  /** The backup, after `git ls-remote` gave it at its commit. `null` in a dry run and after a refusal. */
  readonly backup: Backup | null;
  /** The reason that the backup did not happen, or `null`. Then the tree stays. */
  readonly refused: string | null;
  readonly steps: readonly string[];
}

/** This function gives the lines of a text of git that are not empty. */
function lines(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * This function finds the remote of a backup: the remote of the branch, else `origin`, else the only remote. It gives
 * `null` when the tree has no remote, or more than one and none of them is `origin`.
 */
async function remoteOf(path: string, branch: string | null, runner: WorktreeRunner): Promise<string | null> {
  if (branch !== null) {
    const configured = await runner.git(["-C", path, "config", "--get", `branch.${branch}.remote`]);
    const name = configured.stdout.trim();
    if (configured.code === 0 && name !== "" && name !== ".") return name;
  }
  const listed = await runner.git(["-C", path, "remote"]);
  if (listed.code !== 0) return null;
  const names = lines(listed.stdout);
  if (names.includes("origin")) return "origin";
  return names.length === 1 ? (names[0] as string) : null;
}

/** This function gives a new path for a temporary index, in the temporary folder of the system. */
function temporaryIndex(): string {
  return join(tmpdir(), `headroom-backup-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.index`);
}

/**
 * This function gives the git tree of the files of a worktree, with a temporary index: `read-tree HEAD`, `add -A`, then
 * `write-tree`. The index of the tree does not change. The ignored files are not in the git tree. It gives the error text
 * of git when a step fails. The temporary index goes at the end.
 */
export async function snapshotTree(path: string, runner: WorktreeRunner): Promise<{ readonly tree: string } | { readonly error: string }> {
  const index = temporaryIndex();
  const env = { GIT_INDEX_FILE: index };
  try {
    for (const step of [["read-tree", "HEAD"], ["add", "-A"]]) {
      const result = await runner.git(["-C", path, ...step], { env });
      if (result.code !== 0) return { error: `git ${step.join(" ")} with a temporary index failed: ${lastLines(result.stderr) || `code ${result.code}`}` };
    }
    const written = await runner.git(["-C", path, "write-tree"], { env });
    const tree = written.stdout.trim();
    if (written.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return { error: `git write-tree with a temporary index failed: ${lastLines(written.stderr) || `code ${written.code}`}` };
    return { tree };
  } finally {
    for (const file of [index, `${index}.lock`]) {
      try {
        runner.remove(file);
      } catch {
        // A temporary index that stays in the temporary folder does no harm.
      }
    }
  }
}

/** This function gives the commit of `HEAD` of a tree, or `null`. */
async function headCommit(path: string, runner: WorktreeRunner): Promise<string | null> {
  const result = await runner.git(["-C", path, "rev-parse", "--verify", "HEAD"]);
  const head = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{40,64}$/.test(head) ? head : null;
}

/**
 * This function gives the files that a backup adds to the remote. These are the files of each commit of the backup that is
 * on no remote, also the snapshot commit. A deleted file does not count. It gives `null` when git failed.
 */
async function backupFiles(path: string, commit: string, runner: WorktreeRunner): Promise<string[] | null> {
  const result = await runner.git(["-C", path, "log", "--name-only", "--no-renames", "--diff-filter=d", "--format=", "-z", commit, "--not", "--remotes"]);
  if (result.code !== 0) return null;
  return [...new Set(result.stdout.split(/[\0\n]/).map((name) => name.trim()).filter((name) => name !== ""))];
}

/**
 * This function pushes a backup of a worktree to its remote (wt-backup-before-removal). The steps:
 *
 * 1. It finds the remote and the commit of `HEAD`. A tree with no remote gets a refusal.
 * 2. For a tree with changes, it makes the snapshot commit with a temporary index. Its parent is `HEAD`.
 * 3. It refuses a backup with a file that looks like a secret, unless the repository is private.
 * 4. It reads the backup name with `git ls-remote`. A name that exists is a refusal.
 * 5. It pushes the commit to the name with no force. When the remote refuses the name space, it starts again from step 4
 *    with the fallback branch.
 * 6. It reads the name again with `git ls-remote`. Only the same commit there gives a backup.
 *
 * A refusal changes no file of the tree. After a refusal in step 6, a ref can exist at the remote. It stays.
 */
export async function backupWorktree(path: string, options: BackupOptions): Promise<BackupResult> {
  const { runner } = options;
  const steps: string[] = [];
  const refuse = (reason: string): BackupResult => ({ backup: null, refused: reason, steps });
  const remote = await remoteOf(path, options.branch, runner);
  if (remote === null) return refuse(`${path} has no remote for a backup: no remote of its branch, no origin, and not exactly one remote. The tree stays.`);
  if (options.dryRun === true) {
    steps.push(`A real run first pushes a backup of the work of the tree to ${remote}, under ${BACKUP_REF_PREFIX}/.`);
    return { backup: null, refused: null, steps };
  }
  const head = await headCommit(path, runner);
  if (head === null) return refuse(`git could not read the HEAD of ${path}, so headroom cannot make a backup. The tree stays.`);
  let commit = head;
  let snapshot: string | null = null;
  if (options.dirty) {
    const made = await snapshotTree(path, runner);
    if ("error" in made) return refuse(`${made.error} The tree stays.`);
    const message = `headroom: snapshot of the changes of ${lastPart(path)} before its removal`;
    const committed = await runner.git(["-C", path, "commit-tree", made.tree, "-p", head, "-m", message], { env: SNAPSHOT_IDENTITY });
    const id = committed.stdout.trim();
    if (committed.code !== 0 || !/^[0-9a-f]{40,64}$/.test(id)) return refuse(`git commit-tree failed: ${lastLines(committed.stderr) || `code ${committed.code}`}. The tree stays.`);
    commit = id;
    snapshot = made.tree;
    steps.push(`Made the snapshot commit ${id.slice(0, 12)} of the changes that are not committed, with a temporary index. The tree and its index did not change.`);
  }
  const files = await backupFiles(path, commit, runner);
  if (files === null) return refuse(`git could not list the files of the backup of ${path}. The tree stays.`);
  const secrets = files.filter((file) => looksSecret(file));
  if (secrets.length > 0) {
    const url = await runner.git(["-C", path, "remote", "get-url", remote]);
    const address = url.code === 0 && url.stdout.trim() !== "" ? url.stdout.trim() : remote;
    const visibility: RepoVisibility = runner.visibility === undefined ? "unknown" : await runner.visibility(address);
    const named = `${secrets.slice(0, 3).join(", ")}${secrets.length > 3 ? ` and ${secrets.length - 3} more` : ""}`;
    if (visibility !== "private") {
      const which = visibility === "public" ? "public" : "of unknown visibility, so headroom counts it as public";
      return refuse(`The backup of ${path} holds ${secrets.length === 1 ? "a file that looks" : `${secrets.length} files that look`} like a secret (${named}). The repository of ${remote} is ${which}. headroom pushes no backup, and the tree stays.`);
    }
    steps.push(`The backup holds ${secrets.length === 1 ? "a file that looks" : `${secrets.length} files that look`} like a secret (${named}). The repository is private, so the backup goes on.`);
  }
  const job = jobName(options.branch, path);
  const stamp = backupStamp(options.now ?? Date.now());
  for (const target of backupTargets(job, stamp)) {
    const before = await runner.git(["-C", path, "ls-remote", remote, target.ref], { env: NO_PROMPT });
    if (before.code !== 0) return refuse(`git ls-remote ${remote} failed: ${lastLines(before.stderr) || `code ${before.code}`}. The tree stays.`);
    if (remoteRefCommit(before.stdout, target.ref) !== null) return refuse(`The backup name ${target.ref} exists at ${remote} already. headroom changes no ref that exists, so the tree stays.`);
    const pushed = await runner.git(["-C", path, "push", "--porcelain", remote, `${commit}:${target.ref}`], { env: NO_PROMPT });
    const verdict = pushVerdict(pushed, target.ref);
    const choice = backupChoice(verdict, target);
    if (choice === "fallback") {
      steps.push(`${remote} refused the name ${target.ref} (${verdict.kind === "refused" ? verdict.detail : verdict.kind}). The backup goes to a branch.`);
      continue;
    }
    if (choice === "stop") {
      const detail = verdict.kind === "created" ? "" : verdict.detail;
      const what = verdict.kind === "exists" ? `The backup name ${target.ref} exists at ${remote}. headroom changes no ref that exists` : `The push of the backup to ${remote} ${target.ref} failed`;
      return refuse(`${what}: ${detail}. The tree stays.`);
    }
    const after = await runner.git(["-C", path, "ls-remote", remote, target.ref], { env: NO_PROMPT });
    const found = after.code === 0 ? remoteRefCommit(after.stdout, target.ref) : null;
    if (found !== commit) {
      const seen = after.code !== 0 ? `git ls-remote failed (${lastLines(after.stderr) || `code ${after.code}`})` : found === null ? "git ls-remote does not give the ref" : `git ls-remote gives ${found}`;
      return refuse(`The push of the backup ${commit} to ${remote} ${target.ref} ended, but ${seen}. The tree stays.`);
    }
    steps.push(`Pushed the backup ${commit.slice(0, 12)} to ${remote} ${target.ref}, and git ls-remote gives it at the same commit.`);
    return { backup: { remote, ref: target.ref, commit, head, snapshot, fallback: target.fallback }, refused: null, steps };
  }
  return refuse(`${remote} refused each name of the backup. The tree stays.`);
}

/**
 * This function tells if a tree is still as its backup holds it, immediately before a removal with `--force`. It compares `HEAD`
 * and a new snapshot of the files with the backup. It gives `null` when they are the same, else the reason.
 */
export async function backupStillMatches(path: string, backup: Backup, runner: WorktreeRunner): Promise<string | null> {
  const head = await headCommit(path, runner);
  if (head !== backup.head) return `The HEAD of ${path} changed after its backup.`;
  if (backup.snapshot === null) return null;
  const now = await snapshotTree(path, runner);
  if ("error" in now) return now.error;
  return now.tree === backup.snapshot ? null : `The files of ${path} changed after its backup.`;
}
