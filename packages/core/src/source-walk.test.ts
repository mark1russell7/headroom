import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-walk.ts";
import { scanWorktrees, type FolderEntry, type FolderMeasure, type WorktreeRunner } from "./worktrees.ts";
import type { WalkLimit } from "./source-walk.ts";

/** A folder of `folders` folders with `files` files each. It counts each read of a file, and each read takes `readMs`. */
class Disk {
  reads = 0;
  clock = 0;
  readonly #folders: number;
  readonly #files: number;
  readonly #readMs: number;

  constructor(folders: number, files: number, readMs = 0) {
    this.#folders = folders;
    this.#files = files;
    this.#readMs = readMs;
  }

  entries(path: string): readonly FolderEntry[] {
    const names = (count: number, name: string, kind: FolderEntry["kind"]): FolderEntry[] => Array.from({ length: count }, (_, index) => ({ name: `${name}${index}`, kind }));
    const text = path.replaceAll("\\", "/");
    if (text.endsWith("/git")) return [{ name: "app", kind: "dir" }, { name: "app-big", kind: "dir" }];
    if (text.endsWith("/app-big")) return names(this.#folders, "folder", "dir");
    return /folder\d+$/.test(text) ? names(this.#files, "file", "file") : [];
  }

  stat(path: string): { kind: FolderEntry["kind"]; mtimeMs: number } | null {
    if (/file\d+$/.test(path)) {
      this.reads += 1;
      this.clock += this.#readMs;
      return { kind: "file", mtimeMs: 1000 + this.reads };
    }
    const text = path.replaceAll("\\", "/");
    if (text.endsWith("/app/.git")) return { kind: "dir", mtimeMs: 0 };
    return text.endsWith(".git") ? null : { kind: "dir", mtimeMs: 0 };
  }
}

describe("the walk of the source files of an orphan", () => {
  it("reads each file under the limit", () => {
    const disk = new Disk(3, 5);
    expect(sourceFiles("/r/git/app-big", disk, { files: 15, ms: 1000 }, () => disk.clock)).toEqual({ files: 15, newestMs: 1015, partial: false });
  });

  it("stops at the limit of files", () => {
    const disk = new Disk(1000, 1000);
    expect(sourceFiles("/r/git/app-big", disk, { files: 50, ms: 1000 }, () => disk.clock)).toEqual({ files: 50, newestMs: 1050, partial: true });
    expect(disk.reads).toBe(50);
  });

  it("stops at the limit of time", () => {
    const disk = new Disk(1000, 1000, 10);
    expect(sourceFiles("/r/git/app-big", disk, { files: 1_000_000, ms: 300 }, () => disk.clock)).toMatchObject({ files: 30, partial: true });
    // A tree of empty folders has no file, and the time stops it too.
    let clock = 0;
    expect(sourceFiles("/r/git/app-big", new Disk(1000, 0), { files: 10, ms: 5 }, () => clock++)).toEqual({ files: 0, newestMs: null, partial: true });
  });

  it("limits both walks of the scan, and marks the orphan", async () => {
    const disk = new Disk(200, 200);
    const limits: (WalkLimit | undefined)[] = [];
    const runner: WorktreeRunner = {
      git: async () => ({ code: 0, stdout: "worktree /r/git/app\nHEAD c1\nbranch refs/heads/main\n\n", stderr: "" }),
      entries: (path) => disk.entries(path),
      stat: (path) => disk.stat(path),
      readText: () => null,
      writeText: () => undefined,
      readLink: () => null,
      remove: () => undefined,
      removeTree: () => undefined,
      unlink: () => undefined,
      freeMb: () => null,
      measure: async (_path, limit): Promise<FolderMeasure> => {
        limits.push(limit);
        return { bytes: 10, newestMs: 1, partial: true };
      },
    };
    const scan = await scanWorktrees({ roots: ["/r/git"], runner, sizes: true, platform: "linux" });
    expect(scan.orphans).toMatchObject([{ repo: "app", bytes: 10, partial: true }]);
    // The orphan has 40,000 files. The walk of the source files reads 20,000 at most.
    expect(disk.reads).toBeLessThanOrEqual(20_000);
    expect(limits).toEqual([{ files: 200_000, ms: 20_000 }]);
  });
});
