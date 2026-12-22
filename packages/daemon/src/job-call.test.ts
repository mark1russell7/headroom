import { describe, expect, it } from "vitest";
import { callOfCommand, callText, parseCall, type JobCall } from "./job-call.ts";
import { jobKey, NO_FACTS } from "./job-key.ts";

const FACTS = { ...NO_FACTS, repo: "shop", lock: "0123456789abcdef", packages: 12, warm: true, folder: "packages/core" };

describe("parseCall", () => {
  it("reads a call, and gives null without the option", () => {
    expect(parseCall(undefined)).toBeNull();
    expect(parseCall('{"procedure":"pnpm.install","kind":"install","filter":["core"],"input":{"frozen":true}}')).toEqual({
      procedure: "pnpm.install",
      kind: "install",
      filter: ["core"],
      input: { frozen: true },
    });
  });

  it("takes an unknown or absent kind as other", () => {
    expect(parseCall('{"procedure":"film.encode","kind":"video"}')).toEqual({ procedure: "film.encode", kind: "other", filter: null, input: {} });
  });

  it.each([
    ["no JSON", "pnpm.install", "not JSON"],
    ["a list", "[]", "not an object"],
    ["no procedure", "{}", "procedure"],
    ["a name with a space", '{"procedure":"rm -rf"}', "procedure"],
    ["a filter that is a text", '{"procedure":"a.b","filter":"core"}', "filter"],
    ["an input that is an object", '{"procedure":"a.b","input":{"env":{"A":"b"}}}', "env"],
    ["a long text", JSON.stringify({ procedure: "a.b", input: { x: "y".repeat(5000) } }), "longer"],
  ])("refuses %s with a reason", (_, text, why) => {
    const read = parseCall(text);
    expect(read !== null && "error" in read ? read.error : "").toContain(why);
  });
});

describe("callText", () => {
  it("gives one text for equal calls, in any order of the inputs", () => {
    expect(callText({ procedure: "vitest.run", input: { include: ["a.test.ts"], coverage: true } })).toBe(callText({ procedure: "vitest.run", input: { coverage: true, include: ["a.test.ts"] } }));
  });

  it("leaves out an input that says nothing", () => {
    expect(callText({ procedure: "pnpm.install", input: { frozen: false, packages: [], cwd: "" } })).toBe("pnpm.install");
  });
});

describe("callOfCommand", () => {
  const cases: readonly [string, Pick<JobCall, "procedure" | "kind"> & Partial<JobCall>][] = [
    ["pnpm install", { procedure: "pnpm.install", kind: "install" }],
    ["pnpm i --frozen-lockfile", { procedure: "pnpm.install", kind: "install", input: { frozen: true } }],
    ["pnpm --filter core -F=web install", { procedure: "pnpm.install", kind: "install", filter: ["core", "web"] }],
    ["pnpm exec vitest run a.test.ts b.test.ts --coverage", { procedure: "vitest.run", kind: "test", input: { include: ["a.test.ts", "b.test.ts"], coverage: true } }],
    ["npx vitest run --exclude=e2e", { procedure: "vitest.run", kind: "test", input: { exclude: ["e2e"] } }],
    ["pnpm tsc --noEmit -p tsconfig.test.json", { procedure: "tsc.check", kind: "typecheck", input: { noEmit: true, project: "tsconfig.test.json" } }],
    ["npx playwright test shop.spec.ts --project=chromium", { procedure: "playwright.test", kind: "browser", input: { files: ["shop.spec.ts"], projects: ["chromium"] } }],
    ["docker build -t shop:1 -f Dockerfile.dev --no-cache .", { procedure: "docker.build", kind: "build", input: { dockerfile: "Dockerfile.dev", noCache: true, context: "." } }],
  ];
  it.each(cases)("maps %s", (command, call) => {
    expect(callOfCommand(command.split(" "))).toEqual({ filter: null, input: {}, ...call });
  });

  it.each([
    "pnpm test", // a script of the project
    "pnpm install --reporter silent", // an option that the mapper does not know
    "docker build --build-arg TOKEN=x .", // the value can be a secret
    "vitest", // the watch mode
    "tsc src/a.ts", // no input for the files
    "docker build . other",
    "CI=1 pnpm install",
    "vitest run --exclude", // no value
    "node scripts/gen.mjs",
  ])("gives no call for %s", (command) => {
    expect(callOfCommand(command.split(" "))).toBeNull();
  });

  it("gives no call for a shell line", () => {
    expect(callOfCommand(["sh", "-c", "pnpm install && pnpm test"])).toBeNull();
    expect(callOfCommand(["pnpm install && rm x"])).toBeNull();
  });
});

describe("the key of a call", () => {
  it("is the same for a typed call and for the command of a person", () => {
    const typed = parseCall('{"procedure":"vitest.run","kind":"test","input":{"include":["a.test.ts"],"coverage":true}}') as JobCall;
    const leased = ["node", "/work/shop/node_modules/vitest/vitest.mjs", "run", "--reporter", "json", "a.test.ts"];
    expect(jobKey(leased, FACTS, typed)).toEqual(jobKey(["pnpm", "exec", "vitest", "run", "--coverage", "a.test.ts"], FACTS));
    expect(jobKey(leased, FACTS, typed)).toMatchObject({ kind: "test", repo: "shop", filter: "packages/core", command: 'vitest.run {"coverage":true,"include":["a.test.ts"]}' });
  });

  it("takes the filter of the call, sorted, and the folder with no filter", () => {
    const call: JobCall = { procedure: "pnpm.install", kind: "install", filter: ["web", "core", "web"], input: {} };
    expect(jobKey(["pnpm", "install"], FACTS, call).filter).toBe("core web");
    expect(jobKey(["pnpm", "install"], FACTS, { ...call, filter: null }).filter).toBe("packages/core");
  });

  it("has no absolute path of an input", () => {
    const call: JobCall = { procedure: "docker.build", kind: "build", filter: null, input: { context: "/work/tmp/x1/shop" } };
    expect(jobKey([], FACTS, call).command).not.toContain("/work");
  });
});
