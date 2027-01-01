/**
 * The files of a remote lease as git data. A worker of the pool runs a job on the files of the caller, and it has no way to
 * the computer of the caller. So the caller sends one pack:
 *
 * - The commit of the job. For a tree with changes, it is a snapshot commit with `HEAD` as its parent. The snapshot has each
 *   changed, new and deleted file, also a binary file. The index and the branch of the caller do not change.
 * - The pack is a git bundle of the commits that the worker does not have. With no such commit, there is no pack.
 * - The worker checks the commit out, then it moves `HEAD` back to the real commit. So the changes are not committed there,
 *   and each command of git gives the same answer on the two computers.
 *
 * A changed file whose name looks like a secret stops the transfer. An ignored file is not in the pack.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_FAILED, githubRepoOf, looksSecret, snapshotTree, type WorktreeRunner } from "@headroom/core";
import { toPosix } from "@mark1russell7/files";

/** The name space of the refs of the packs. It is outside `refs/heads`, so a push does not send it. */
export const PACK_REF_PREFIX = "refs/headroom/pack";
/** The most commits that the caller names to a worker. The worker answers with the newest one that it has. */
export const KNOWN_COMMITS = 200;

/** The author of a snapshot commit. The times are fixed, so the same files give the same commit, and a worker can have it already. */
const SNAPSHOT_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "headroom",
  GIT_AUTHOR_EMAIL: "headroom@localhost",
  GIT_AUTHOR_DATE: "@0 +0000",
  GIT_COMMITTER_NAME: "headroom",
  GIT_COMMITTER_EMAIL: "headroom@localhost",
  GIT_COMMITTER_DATE: "@0 +0000",
};

/** The part of the runner that this file uses. */
export type GitRunner = Pick<WorktreeRunner, "git" | "remove">;

/** The source of a job: the repository and the commit of the current folder. */
export interface JobSource {
  /** The top folder of the worktree. */
  readonly root: string;
  /** The folder of the job in the worktree, with `/`. It is empty for the top folder. */
  readonly folder: string;
  /** The repository as `github.com/<owner>/<name>`, in lower case. It holds no credential. */
  readonly repository: string;
  /** The commit of `HEAD`. */
  readonly head: string;
  /** The commit with the files of the job: `head`, or the snapshot commit of a tree with changes. */
  readonly commit: string;
  /** The files that differ from `head`. */
  readonly changed: readonly string[];
  /** The commits that a worker can have, the newest first. */
  readonly known: readonly string[];
}

/** A reason that the files of a job cannot leave this computer. */
export class FilesRefused extends Error {
  override readonly name = "FilesRefused";
  constructor(message: string) {
    super(message);
    withErrorKind(this, "refused");
  }
}

const COMMIT = /^[0-9a-f]{40,64}$/;

/** This function tells if a text is the full id of a commit. */
export function isCommit(text: string): boolean {
  return COMMIT.test(text);
}

/** This function gives the id of a repository from the URL of its remote, or `null` when the URL is not of GitHub. */
export function repositoryId(url: string): string | null {
  const repo = githubRepoOf(url);
  return repo === null ? null : `github.com/${repo.owner}/${repo.name}`.toLowerCase();
}

/** This function runs git in a folder and gives its output. It throws with the last line of the errors. */
export async function gitText(runner: GitRunner, folder: string, args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<string> {
  const result = await runner.git(["-C", folder, ...args], { env });
  if (result.code === 0) return result.stdout.trim();
  throw withErrorKind(new Error(`git ${args[0] ?? ""} failed: ${result.stderr.trim().split("\n").at(-1) ?? `code ${result.code}`}`), COMMAND_FAILED);
}

/**
 * This function reads the source of a job in the folder `cwd`. It throws `FilesRefused` when the files cannot leave this
 * computer. One start of git answers each question of `rev-parse`, because each start counts in the start limit.
 */
export async function readSource(cwd: string, runner: GitRunner): Promise<JobSource> {
  const found = await runner.git(["-C", cwd, "rev-parse", "--show-toplevel", "--show-prefix", "HEAD", "HEAD^{tree}"]);
  // At the top folder, the line of the prefix is empty. So the text keeps its empty lines.
  const [root, prefix, head, tree] = found.stdout.split("\n");
  if (found.code !== 0 || root === undefined || prefix === undefined || head === undefined || !isCommit(head)) throw new FilesRefused("the folder is not in a git repository with a commit");
  const repository = repositoryId((await runner.git(["-C", root, "remote", "get-url", "origin"])).stdout.trim());
  if (repository === null) throw new FilesRefused("the repository has no remote `origin` on GitHub, so a worker cannot know it");
  // The real path of git and the current folder can differ by a link, so git gives the folder too.
  const folder = prefix.replace(/\/$/, "");
  const snapshot = await snapshotTree(root, runner as WorktreeRunner);
  if ("error" in snapshot) throw new FilesRefused(snapshot.error);
  let commit = head;
  let changed: string[] = [];
  if (snapshot.tree !== tree) {
    commit = await gitText(runner, root, ["commit-tree", snapshot.tree, "-p", head, "-m", "The files of a remote lease"], SNAPSHOT_ENV);
    changed = (await gitText(runner, root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--diff-filter=d", head, commit])).split("\0").filter((name) => name !== "");
  }
  const secret = changed.find((name) => looksSecret(name));
  if (secret !== undefined) throw new FilesRefused(`the changed file ${secret} looks like a secret`);
  const known = (await gitText(runner, root, ["rev-list", `--max-count=${KNOWN_COMMITS}`, "HEAD"])).split("\n");
  return { root, folder: toPosix(folder), repository, head, commit, changed, known: commit === head ? known : [commit, ...known] };
}

/** The pack of a job. */
export interface Pack {
  /** The bundle, or `null` when the worker has the commit. */
  readonly file: string | null;
  readonly bytes: number;
}

/**
 * This function writes the pack of a job into `folder`: the commits that a worker with the commit `have` does not have.
 * With `have` null, the pack has the full history of the commit.
 */
export async function writePack(source: Pick<JobSource, "root" | "commit">, have: string | null, folder: string, runner: GitRunner): Promise<Pack> {
  if (have === source.commit) return { file: null, bytes: 0 };
  const id = randomUUID();
  const ref = `${PACK_REF_PREFIX}/${id}`;
  const file = join(folder, `${id}.bundle`);
  await gitText(runner, source.root, ["update-ref", ref, source.commit]);
  try {
    await gitText(runner, source.root, ["bundle", "create", "--quiet", file, ref, ...(have === null ? [] : [`^${have}`])]);
  } catch (error) {
    rmSync(file, { force: true });
    throw error;
  } finally {
    await runner.git(["-C", source.root, "update-ref", "-d", ref]);
  }
  return { file, bytes: statSync(file).size };
}

/** This function gives the newest of the commits that a clone has, or `null`. `known` has the newest commit first. */
export async function newestKnown(clone: string, known: readonly string[], runner: GitRunner): Promise<string | null> {
  const commits = known.filter(isCommit);
  if (commits.length === 0) return null;
  // One start of git tells it for all the commits. It keeps their order, and it leaves out each commit that it does not have.
  const found = await runner.git(["-C", clone, "rev-list", "--no-walk=unsorted", "--ignore-missing", ...commits]);
  return found.code === 0 ? (found.stdout.split("\n").find(isCommit) ?? null) : null;
}

/** This function estimates the size of a pack in bytes, before a pack exists. It gives 0 when git cannot tell it. */
export async function packEstimate(source: Pick<JobSource, "root" | "commit">, have: string | null, runner: GitRunner): Promise<number> {
  if (have === source.commit) return 0;
  const read = await runner.git(["-C", source.root, "rev-list", "--disk-usage", "--objects", source.commit, ...(have === null ? [] : [`^${have}`])]);
  const bytes = Number(read.stdout.trim());
  return read.code === 0 && Number.isFinite(bytes) ? bytes : 0;
}
