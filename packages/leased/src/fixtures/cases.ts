/** The call of each procedure with a resource model, for the tests, and the command of a person for the same work. */

export interface LeasedCase {
  readonly input: Readonly<Record<string, unknown>>;
  /** The command that headroom maps to the same call. It is absent for a procedure with no mapped command. */
  readonly command?: readonly string[];
  /** The false tool that runs. */
  readonly tool: string;
  /** False on Windows: Node starts no script as `docker` there. */
  readonly posixOnly?: true;
}

/** A new procedure with a resource model needs a case here. The gate fails without it. */
export const CASES: Readonly<Record<string, LeasedCase>> = {
  "vitest.run": { input: { include: ["a.test.ts"], coverage: true }, command: ["vitest", "run", "a.test.ts", "--coverage"], tool: "vitest" },
  "vitest.coverage": { input: { include: ["a.test.ts"] }, tool: "vitest" },
  "pnpm.install": { input: { frozen: true, filter: ["core"] }, command: ["pnpm", "--filter", "core", "install", "--frozen-lockfile"], tool: "pnpm" },
  "pnpm.add": { input: { packages: ["a-package"] }, tool: "pnpm" },
  "pnpm.remove": { input: { packages: ["a-package"] }, tool: "pnpm" },
  "pnpm.update": { input: {}, tool: "pnpm" },
  "tsc.check": { input: { project: "tsconfig.json", noEmit: true }, command: ["tsc", "--project", "tsconfig.json", "--noEmit"], tool: "tsc" },
  "playwright.test": {
    input: { files: ["shop.spec.ts"], projects: ["chromium"], grep: "cart", workers: "2" },
    command: ["playwright", "test", "shop.spec.ts", "--project=chromium", "--grep=cart", "--workers=2"],
    tool: "playwright",
  },
  "docker.build": { input: { context: ".", tag: "app", dockerfile: "Dockerfile", noCache: true }, command: ["docker", "build", "-t", "app", "-f", "Dockerfile", "--no-cache", "."], tool: "docker", posixOnly: true },
};
