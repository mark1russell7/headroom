import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { bookDifferences, type Book } from "./book.ts";
import { parseArcMax, parseGuestConfig, readHypervisor, type Guest, type HypervisorRead, type PveFiles } from "./proxmox.ts";

const MIB = 1024 * 1024;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This function writes the files of a false node and gives its folders. */
function node(files: Readonly<Record<string, string>>): { pve: string; cgroup: string; proc: string } {
  const root = mkdtempSync(join(tmpdir(), "headroom-node-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { pve: join(root, "pve"), cgroup: join(root, "cgroup"), proc: join(root, "proc") };
}

const NODE = {
  "pve/qemu-server/100.conf": "#memory: 1\nname: build-1\nmemory: 24576\nballoon: 0\n\n[PENDING]\nmemory: 30000\n\n[before]\nmemory: 4096\nname: old\n",
  "pve/qemu-server/9001.conf": "name: runner-1\nmemory: current=8192\n",
  "pve/qemu-server/9000.conf": "name: image\nmemory: 2048\ntemplate: 1\n",
  "pve/lxc/103.conf": "hostname: site\nmemory: 512\n",
  "cgroup/qemu.slice/100.scope/cgroup.events": "populated 1\nfrozen 0\n",
  "cgroup/qemu.slice/100.scope/memory.current": `${20_000 * MIB}\n`,
  "cgroup/lxc/103/cgroup.events": "populated 0\nfrozen 0\n",
  "cgroup/lxc/103/memory.current": "0\n",
  "proc/spl/kstat/zfs/arcstats": `13 1 0x01 147 39984 5 9\nname                            type data\nc                               4    ${4096 * MIB}\nc_max                           4    ${8192 * MIB}\n`,
};

describe("the guests of a node", () => {
  it("gives each guest with its size of this time, its state and its use", async () => {
    expect(await readHypervisor(node(NODE))).toEqual({
      problem: null,
      hypervisor: {
        cacheMaxMb: 8192,
        guests: [
          { id: 100, kind: "vm", name: "build-1", memoryMb: 24_576, running: true, usedMb: 20_000 },
          { id: 103, kind: "container", name: "site", memoryMb: 512, running: false, usedMb: null },
          { id: 9001, kind: "vm", name: "runner-1", memoryMb: 8192, running: false, usedMb: null },
        ],
      },
    } satisfies HypervisorRead);
  });

  it("gives no hypervisor and no problem on a computer with no Proxmox", async () => {
    expect(await readHypervisor(node({}))).toEqual({ hypervisor: null, problem: null });
  });

  it("gives a problem, not an empty list, when a guest file is bad", async () => {
    const bad = await readHypervisor(node({ "pve/qemu-server/100.conf": "memory: much\n" }));
    expect(bad.hypervisor).toBeNull();
    expect(bad.problem).toContain("much");
  });

  // Windows has no mode that refuses a read, and the user root can read each file.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("gives a problem when a guest file refuses the read", async () => {
    const roots = node(NODE);
    chmodSync(join(roots.pve, "qemu-server", "100.conf"), 0);
    expect((await readHypervisor(roots)).problem).toContain("EACCES");
  });

  it("reads the files of /etc/pve with the asynchronous reads that it gets, and a read that never ends leaves a promise that never ends", async () => {
    const roots = node(NODE);
    const paths: string[] = [];
    const files: PveFiles = {
      readdir: async (path) => {
        paths.push(path);
        return path.endsWith("qemu-server") ? ["100.conf"] : [];
      },
      readFile: async (path) => {
        paths.push(path);
        return "name: only\nmemory: 1024\n";
      },
    };
    const read = await readHypervisor(roots, files);
    expect(read.hypervisor?.guests.map((guest) => guest.name)).toEqual(["only"]);
    expect(paths.every((path) => path.startsWith(roots.pve ?? ""))).toBe(true);
    // A FUSE read that hangs: the promise stays open, and the event loop stays free.
    const hung = readHypervisor(roots, { readdir: () => new Promise<string[]>(() => undefined), readFile: () => new Promise<string>(() => undefined) });
    const outcome = await Promise.race([hung.then(() => "ended"), new Promise<string>((resolve) => setTimeout(() => resolve("open"), 30))]);
    expect(outcome).toBe("open");
  });

  it("uses the default size of Proxmox for a file with no size, and no cache limit for a text with none", () => {
    expect(parseGuestConfig("arch: amd64\n", "container")).toEqual({ name: null, memoryMb: 512, template: false });
    expect(parseArcMax("c 4 12\n")).toBeNull();
  });

  it("drops the spaces around a value and the end of a Windows line", () => {
    expect(parseGuestConfig("name: \t build 1 \t\r\nmemory:2048\r\n", "vm")).toEqual({ name: "build 1", memoryMb: 2048, template: false });
  });

  it("reads a line with many spaces in linear time", () => {
    const text = `name: a${" ".repeat(300_000)}b\nmemory: 1024\n`;
    expect(parseGuestConfig(text, "vm").memoryMb).toBe(1024);
  });
});

const BOOK: Book = {
  memoryMb: 61_403,
  cacheMaxMb: 8192,
  guests: [
    { id: 100, kind: "vm", name: "build-1", memoryMb: 24_576 },
    { id: 103, kind: "container", name: "site", memoryMb: 512 },
  ],
  pools: [{ name: "runners", firstId: 9001, lastId: 9099, slots: 2, memoryMb: 8192 }],
};

const guest = (id: number, memoryMb: number, more: Partial<Guest> = {}): Guest => ({ id, kind: "vm", name: `g${id}`, memoryMb, running: true, usedMb: 1, ...more });
const AGREES: readonly Guest[] = [guest(100, 24_576), guest(103, 512, { kind: "container" }), guest(9001, 8192), guest(9002, 8192)];
const readOf = (guests: readonly Guest[], cacheMaxMb: number | null = 8192): HypervisorRead => ({ hypervisor: { guests, cacheMaxMb }, problem: null });
const kinds = (read: HypervisorRead, totalMb = BOOK.memoryMb): string[] => bookDifferences(BOOK, read, totalMb).map((each) => `${each.kind} ${each.subject}`);

describe("the differences between the book and the node", () => {
  it("gives none when the two agree, also with a small change of the total from a new kernel", () => {
    expect(kinds(readOf(AGREES))).toEqual([]);
    expect(kinds(readOf(AGREES), BOOK.memoryMb - 40)).toEqual([]);
    // A pool guest that does not run yet has the size of its image.
    expect(kinds(readOf([...AGREES, guest(9003, 2048, { running: false })]))).toEqual([]);
  });

  it("gives the two values and one sentence for a guest with a different size", () => {
    expect(bookDifferences(BOOK, readOf([guest(100, 30_000), ...AGREES.slice(1)]), BOOK.memoryMb)).toEqual([
      { kind: "guest-size", subject: "vm 100", book: 24_576, actual: 30_000, text: "The vm 100 (g100) has 30000 MB, and the book gives 24576 MB." },
    ]);
  });

  it.each<[string, HypervisorRead, number, string[]]>([
    ["an absent memory module", readOf(AGREES), 45_000, ["memory node"]],
    ["a different cache limit", readOf(AGREES, 16_384), BOOK.memoryMb, ["cache disk cache"]],
    ["an absent guest", readOf(AGREES.slice(1)), BOOK.memoryMb, ["guest-missing vm 100"]],
    ["a container with the number of a machine", readOf([guest(100, 24_576, { kind: "container" }), ...AGREES.slice(1)]), BOOK.memoryMb, ["guest-missing vm 100", "guest-unknown container 100"]],
    ["a guest that the book does not have", readOf([...AGREES, guest(200, 1024, { running: false })]), BOOK.memoryMb, ["guest-unknown vm 200"]],
    ["a pool guest of a different size", readOf([...AGREES.slice(0, 3), guest(9002, 4096)]), BOOK.memoryMb, ["guest-size vm 9002"]],
    ["a pool above its slots", readOf([...AGREES, guest(9003, 8192)]), BOOK.memoryMb, ["pool-slots pool runners"]],
    ["guests that are not readable", { hypervisor: null, problem: "EACCES" }, BOOK.memoryMb, ["hypervisor node"]],
    ["a computer with no hypervisor", { hypervisor: null, problem: null }, BOOK.memoryMb, ["hypervisor node"]],
  ])("finds %s", (_name, read, totalMb, expected) => {
    expect(kinds(read, totalMb)).toEqual(expected);
  });

  it("finds each changed size and no other (seeded property)", () => {
    const changes = fc.record({ vm: fc.integer({ min: -4096, max: 4096 }), container: fc.integer({ min: -256, max: 4096 }), runners: fc.array(fc.integer({ min: -4096, max: 4096 }), { maxLength: 2 }) });
    fc.assert(
      fc.property(changes, ({ vm, container, runners }) => {
        const guests = [guest(100, 24_576 + vm), guest(103, 512 + container, { kind: "container" }), ...runners.map((change, index) => guest(9001 + index, 8192 + change))];
        const expected = [...(vm === 0 ? [] : ["guest-size vm 100"]), ...(container === 0 ? [] : ["guest-size container 103"]), ...runners.flatMap((change, index) => (change === 0 ? [] : [`guest-size vm ${9001 + index}`]))];
        expect(kinds(readOf(guests))).toEqual(expected);
      }),
      { seed: seedOf("headroom book differences"), numRuns: 300 },
    );
  });
});
