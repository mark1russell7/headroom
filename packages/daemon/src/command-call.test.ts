import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseCLI } from "vitest/node";
import { callOfCommand, readCommand, type ReadCommand, type UnreadReason } from "./command-call.ts";
import { TYPED_COMMANDS } from "./fixtures/typed-commands.ts";
import type { CallValue, JobCall } from "./job-call.ts";

const words = (command: string): string[] => command.split(" ");

describe("callOfCommand", () => {
  const cases: readonly [string, Pick<JobCall, "procedure" | "kind"> & Partial<JobCall>][] = [
    ["pnpm install", { procedure: "pnpm.install", kind: "install" }],
    ["pnpm i --frozen-lockfile", { procedure: "pnpm.install", kind: "install", input: { frozen: true } }],
    ["pnpm --filter core -F=web install", { procedure: "pnpm.install", kind: "install", filter: ["core", "web"] }],
    ["pnpm install --no-frozen-lockfile --offline", { procedure: "pnpm.install", kind: "install", input: { noFrozen: true, offline: true } }],
    ["pnpm -r install left-pad --save-dev", { procedure: "pnpm.install", kind: "install", input: { recursive: true, packages: ["left-pad"], dev: true } }],
    ["pnpm exec vitest run a.test.ts b.test.ts --coverage", { procedure: "vitest.run", kind: "test", input: { include: ["a.test.ts", "b.test.ts"], coverage: true } }],
    ["npx vitest run --exclude=e2e", { procedure: "vitest.run", kind: "test", input: { exclude: ["e2e"] } }],
    ["npx --no-install vitest run src/shop --config vitest.unit.config.ts --maxWorkers=1", { procedure: "vitest.run", kind: "test", input: { include: ["src/shop"], config: "vitest.unit.config.ts", maxWorkers: "1" } }],
    ["node node_modules/vitest/vitest.mjs run -t adds --bail=1", { procedure: "vitest.run", kind: "test", input: { testNamePattern: "adds", bail: 1 } }],
    ["node /work/shop/node_modules/vitest/vitest.mjs run --root packages/core", { procedure: "vitest.run", kind: "test", input: { root: "packages/core" } }],
    ["../../node_modules/.bin/vitest run --project unit --project=e2e --dir src", { procedure: "vitest.run", kind: "test", input: { projects: ["unit", "e2e"], dir: "src" } }],
    ["pnpm --dir packages/core exec vitest run --reporter=dot", { procedure: "vitest.run", kind: "test" }],
    ["pnpm tsc --noEmit -p tsconfig.test.json", { procedure: "tsc.check", kind: "typecheck", input: { noEmit: true, project: "tsconfig.test.json" } }],
    ["node node_modules/typescript/bin/tsc -b packages/core", { procedure: "tsc.check", kind: "typecheck", input: { build: true, project: "packages/core" } }],
    ["npx playwright test shop.spec.ts --project=chromium", { procedure: "playwright.test", kind: "browser", input: { files: ["shop.spec.ts"], projects: ["chromium"] } }],
    ["npx playwright test shop.spec.ts --project chromium webkit -j 2 -g pays", { procedure: "playwright.test", kind: "browser", input: { files: ["shop.spec.ts"], projects: ["chromium", "webkit"], workers: "2", grep: "pays" } }],
    ["docker build -t shop:1 -f Dockerfile.dev --no-cache .", { procedure: "docker.build", kind: "build", input: { dockerfile: "Dockerfile.dev", noCache: true, context: "." } }],
  ];
  it.each(cases)("maps %s", (command, call) => {
    expect(callOfCommand(words(command), "/work/shop/packages/core")).toEqual({ filter: null, input: {}, ...call });
  });

  it.each<[string, UnreadReason]>([
    ["pnpm test", "program"], // a script of the project
    ["pnpm run vitest run", "program"], // a script of the project
    ["pnpm install --reporter silent", "option"], // an option that the mapper does not know
    ["pnpm install --frozen-lockfile --no-frozen-lockfile", "option"], // the last one wins in pnpm
    ["pnpm install --frozen-lockfile false", "word"], // the value of the flag, not a package
    ["pnpm -r exec vitest run", "option"], // one run in each package
    ["docker build --build-arg TOKEN=x .", "option"], // the value can be a secret
    ["docker build . other", "word"],
    ["playwright test -g=cart", "option"], // playwright reads the text "=cart"
    ["vitest", "program"], // the watch mode
    ["vitest run --exclude", "option"], // no value
    ["vitest run --exclude --coverage", "option"], // no value
    ["vitest run --coverage=false", "option"],
    ["vitest run --maxWorkers=2 --maxWorkers=4", "option"], // an error in vitest
    ["vitest run --maxWorkers=many", "option"],
    ["vitest run -u a.test.ts", "option"], // vitest takes the file as the value of -u
    ["vitest run -- a.test.ts", "option"],
    ["tsc src/a.ts", "word"], // no input for the files
    ["tsc --project=tsconfig.json", "option"], // the compiler does not read this form
    ["tsc -b @options.txt", "word"], // the options are in the file
    ["CI=1 pnpm install", "program"],
    ["node scripts/gen.mjs", "program"],
    ["node --inspect node_modules/vitest/vitest.mjs run", "program"],
    ["node vendor/vitest/vitest.mjs run", "program"], // no tool of the project
    ["packages/a/node_modules/.bin/vitest run", "program"], // the tool of another folder
    ["bin/tsc --noEmit", "program"],
    ["npx vitest@4 run", "program"], // another version
    ["npx", "program"],
  ])("gives no call for %s", (command, reason) => {
    expect(readCommand(words(command))).toBe(reason);
    expect(callOfCommand(words(command))).toBeNull();
  });

  it("reads a tool with an absolute path only when its node_modules is at or above the folder of the command", () => {
    const tool = "/work/shop/node_modules/.bin/vitest";
    for (const folder of ["/work/shop", "/work/shop/", "/work/shop//", "/work/shop/packages/core"]) expect(callOfCommand([tool, "run"], folder), folder).toMatchObject({ procedure: "vitest.run" });
    for (const folder of [undefined, "/work", "/work/shop-two", "/work/other"]) expect(readCommand([tool, "run"], folder), folder).toBe("program");
    expect(callOfCommand(["C:\\Work\\shop\\node_modules\\.bin\\tsc.cmd"], "c:\\work\\shop\\packages")).toMatchObject({ procedure: "tsc.check" });
    expect(readCommand(["/work/shop/../other/node_modules/.bin/vitest", "run"], "/work/shop/packages")).toBe("program");
    expect(callOfCommand(["sh", "-c", `${tool} run`], "/work/shop")).toMatchObject({ procedure: "vitest.run" });
  });

  it("reads a plain line of a shell, and no other line", () => {
    expect(callOfCommand(["bash", "-c", "pnpm exec vitest run a.test.ts"])).toEqual(callOfCommand(words("pnpm exec vitest run a.test.ts")));
    for (const line of ["pnpm install && pnpm test", "pnpm install; ls", "vitest run $FILES", "vitest run *.test.ts", "vitest run 'a b'", "pnpm install\nls"]) expect(callOfCommand(["sh", "-c", line]), line).toBeNull();
    expect(callOfCommand(["sh", "-c", "pnpm install", "extra"])).toBeNull();
    expect(callOfCommand(["pnpm install && rm x"])).toBeNull();
  });

  it("keeps the inputs that do not change the memory apart from the call", () => {
    const read = readCommand(words("pnpm --dir packages/core exec vitest run --reporter=dot --outputFile=out.json")) as ReadCommand;
    expect(read.call.input).toEqual({});
    expect(read.input).toEqual({ cwd: "packages/core", reporter: "dot", outputFile: "out.json" });
    expect((readCommand(words("vitest run --reporter=dot --reporter=json")) as ReadCommand).input).toEqual({ reporter: ["dot", "json"] });
  });

  it("tells when a script of the project can have the name of the tool", () => {
    expect(readCommand(words("pnpm vitest run"))).toMatchObject({ byName: true });
    expect(readCommand(words("pnpm exec vitest run"))).toMatchObject({ byName: false });
  });
});

/** How a person types each input. The table does not use the rules of the mapper, so it is a second view of each command. */
type Print = Readonly<Record<string, (value: CallValue) => readonly string[]>>;
const texts = (value: CallValue): readonly string[] => value as readonly string[];
const on = (option: string) => (): readonly string[] => [option];
const one = (option: string) => (value: CallValue): readonly string[] => [option, String(value)];
const each = (option: string) => (value: CallValue): readonly string[] => texts(value).flatMap((text) => [option, text]);
const all = (value: CallValue): readonly string[] => texts(value);
const PRINTS: Readonly<Record<string, { readonly start: readonly string[]; readonly words: string | null; readonly print: Print }>> = {
  "pnpm.install": {
    start: ["pnpm", "install"],
    words: "packages",
    print: { packages: all, dev: on("--save-dev"), frozen: on("--frozen-lockfile"), noFrozen: on("--no-frozen-lockfile"), offline: on("--offline"), preferOffline: on("--prefer-offline"), ignoreScripts: on("--ignore-scripts"), lockfileOnly: on("--lockfile-only"), recursive: on("-r") },
  },
  "vitest.run": {
    start: ["pnpm", "exec", "vitest", "run"],
    words: "include",
    print: { include: all, coverage: on("--coverage"), passWithNoTests: on("--passWithNoTests"), exclude: each("--exclude"), projects: each("--project"), maxWorkers: one("--maxWorkers"), config: one("--config"), root: one("--root"), dir: one("--dir"), testNamePattern: one("-t"), bail: one("--bail") },
  },
  "tsc.check": { start: ["pnpm", "exec", "tsc"], words: null, print: { build: on("-b"), noEmit: on("--noEmit"), project: one("-p") } },
  "playwright.test": { start: ["pnpm", "exec", "playwright", "test"], words: "files", print: { files: all, projects: (value) => ["--project", ...texts(value)], grep: one("--grep"), workers: one("--workers"), config: one("--config") } },
  "docker.build": { start: ["docker", "build"], words: "context", print: { context: (value) => [String(value)], dockerfile: one("--file"), noCache: on("--no-cache") } },
};

/** This function gives the arguments of a call: the words first, then each option. */
function argvOfCall(call: JobCall): string[] {
  const { start, words: first, print } = PRINTS[call.procedure] ?? { start: [], words: null, print: {} };
  const { build, project, ...rest } = call.input;
  const filter = (call.filter ?? []).flatMap((name) => ["--filter", name]);
  const opened = start[0] === "pnpm" ? ["pnpm", ...filter, ...start.slice(1)] : start;
  if (build === true) return [...opened, "-b", ...(project === undefined ? [] : [String(project)]), ...Object.keys(rest).flatMap((name) => print[name]?.(rest[name] as CallValue) ?? [`no print of ${name}`])];
  // The option of the projects takes each word after it, so it is not before a word.
  const names = Object.keys(call.input).sort((a, b) => Number(b === first) - Number(a === first));
  return [...opened, ...names.flatMap((name) => print[name]?.(call.input[name] as CallValue) ?? [`no print of ${name}`])];
}

const text = fc.oneof(fc.stringMatching(/^[a-z][a-z0-9_./@:-]{0,10}$/), fc.constantFrom("a title", "a=b", "../a", "/work/a", "*.test.ts", "über", "1")).filter((word) => word !== "true" && word !== "false");
const some = fc.uniqueArray(text, { minLength: 1, maxLength: 3 });
const yes = fc.constant(true);
const workers = fc.constantFrom("1", "4", "50%");
const inputs = (record: Record<string, fc.Arbitrary<CallValue>>): fc.Arbitrary<Record<string, CallValue>> => fc.record(record, { requiredKeys: [] }) as fc.Arbitrary<Record<string, CallValue>>;
const callArb = (procedure: string, kind: JobCall["kind"], input: fc.Arbitrary<Record<string, CallValue>>): fc.Arbitrary<JobCall> =>
  fc.record({ procedure: fc.constant(procedure), kind: fc.constant(kind), filter: procedure === "docker.build" ? fc.constant(null) : fc.option(some.map((names) => [...names].sort())), input });
/** Each call that the mapper can give. */
const anyCall: fc.Arbitrary<JobCall> = fc.oneof(
  callArb(
    "pnpm.install",
    "install",
    inputs({ packages: some, dev: yes, frozen: yes, noFrozen: yes, offline: yes, preferOffline: yes, ignoreScripts: yes, lockfileOnly: yes, recursive: yes }).filter((input) => input["frozen"] === undefined || input["noFrozen"] === undefined),
  ),
  callArb("vitest.run", "test", inputs({ include: some, coverage: yes, passWithNoTests: yes, exclude: some, projects: some, maxWorkers: workers, config: text, root: text, dir: text, testNamePattern: text, bail: fc.nat(99) })),
  callArb("tsc.check", "typecheck", inputs({ build: yes, noEmit: yes, project: text })),
  callArb("playwright.test", "browser", inputs({ files: some, projects: some, grep: text, workers, config: text })),
  callArb("docker.build", "build", inputs({ context: text, dockerfile: text, noCache: yes })),
);

/** Options of the five programs that change the job, and that the mapper does not know. */
const UNKNOWN = ["-u", "--update", "--watch", "-w", "--shard=1/2", "--no-coverage", "--coverage.provider=v8", "--browser", "--incremental", "--declaration", "--force", "--prod", "-P", "--headed", "--ui", "--target=a", "--build-arg=A=1", "--platform=linux/arm64", "--", "-"];
const unknownOption = fc.oneof(fc.constantFrom(...UNKNOWN), fc.stringMatching(/^--x[a-z]{1,8}(=[a-z0-9]{0,4})?$/));

describe("the laws of the mapper", () => {
  it("maps the arguments of a call back to the same call", () => {
    fc.assert(
      fc.property(anyCall, (call) => {
        expect(callOfCommand(argvOfCall(call))).toEqual(call);
      }),
      { seed: seedOf("command call there and back"), numRuns: 1000 },
    );
  });

  it("gives no call for a command with one unknown option, at each place", () => {
    fc.assert(
      fc.property(anyCall, unknownOption, fc.nat(), (call, option, place) => {
        const argv = argvOfCall(call);
        const at = 1 + (place % argv.length);
        expect(callOfCommand([...argv.slice(0, at), option, ...argv.slice(at)])).toBeNull();
      }),
      { seed: seedOf("command call unknown option"), numRuns: 2000 },
    );
  });

  it("reads a command of vitest as vitest reads it", () => {
    const word = fc.constantFrom("a.test.ts", "src/b", "true", "false", "", "a b", "x=y", "2");
    const options = ["--coverage", "--coverage.enabled", "--passWithNoTests", "--exclude", "--project", "-p", "--maxWorkers", "--config", "-c", "--root", "-r", "--dir", "--testNamePattern", "-t", "--bail", "--reporter", "--outputFile", "--update", "-u", "--watch", "--no-coverage", "--silent", "--pool", "--max-workers", "--"];
    const part = fc.oneof(word, fc.constantFrom(...options), fc.tuple(fc.constantFrom(...options), word).map((pair) => pair.join("=")), fc.constantFrom("--maxWorkers=2", "--bail=1", "--maxWorkers=50%"));
    let read = 0;
    fc.assert(
      fc.property(fc.array(part, { maxLength: 6 }), (argv) => {
        const call = callOfCommand(["vitest", "run", ...argv]);
        if (call === null) return;
        read++;
        const { filter, options: given } = parseCLI(["vitest", "run", ...argv]);
        const list = (value: unknown): string[] | undefined => (value === undefined ? undefined : [value].flat().map(String));
        const single = (value: unknown): string | undefined => (value === undefined ? undefined : String(value));
        const theirs = {
          include: filter.length === 0 ? undefined : filter.map(String),
          coverage: given.coverage?.enabled,
          passWithNoTests: given.passWithNoTests,
          exclude: list(given.exclude),
          projects: list(given.project),
          maxWorkers: single(given.maxWorkers),
          config: single(given.config),
          root: single(given.root),
          dir: single(given.dir),
          testNamePattern: single(given.testNamePattern),
          bail: given.bail,
        };
        expect(call.input).toEqual(Object.fromEntries(Object.entries(theirs).filter(([, value]) => value !== undefined)));
      }),
      { seed: seedOf("command call of vitest"), numRuns: 5000 },
    );
    // A mapper that reads nothing passes the comparison, so the count of the commands that it read has a floor.
    expect(read).toBeGreaterThan(500);
    // The parser of vitest runs 5000 times here. On a busy CI machine that took more than the default limit of 5 s.
  }, 30_000);
});

describe("the share of the commands that the mapper reads", () => {
  const reads = TYPED_COMMANDS.map(([count, argv]) => ({ count, argv, read: readCommand(argv) }));
  const sum = (rows: typeof reads): number => rows.reduce((total, { count }) => total + count, 0);

  it("is 95 percent of the typed commands of the ledger", () => {
    expect(sum(reads)).toBe(3604);
    expect(sum(reads.filter(({ read }) => typeof read !== "string"))).toBe(3437);
  });

  it("has a reason for each command that it does not read", () => {
    expect(sum(reads.filter(({ read }) => read === "option"))).toBe(104);
    expect(sum(reads.filter(({ read }) => read === "program"))).toBe(63);
  });

  it("holds the first law for each command of the ledger", () => {
    for (const { argv, read } of reads) if (typeof read !== "string") expect(callOfCommand(argvOfCall(read.call)), argv.join(" ")).toEqual(read.call);
  });
});
