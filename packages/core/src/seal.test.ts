import { describe, expect, it } from "vitest";
import { userSeal } from "./seal.ts";

describe("the seal of a secret", () => {
  it("gives no seal on Linux and macOS, because the mode of the file is the protection", async () => {
    expect(await userSeal("linux")).toBeNull();
    expect(await userSeal("darwin")).toBeNull();
  });

  it.runIf(process.platform === "win32")("gives the bytes back on Windows, hides them in the sealed bytes, and refuses changed bytes", async () => {
    const seal = await userSeal();
    if (seal === null) throw new Error("Windows gives a seal");
    // An environment of a job has many KB, and it can have each character.
    const plain = Buffer.from(JSON.stringify({ TOKEN: "secret-value", NAME: "Zürich ✓", PATH: "C:\\tools;".repeat(3000) }));
    const sealed = seal.seal(plain);
    expect(Buffer.from(sealed).includes(Buffer.from("secret-value"))).toBe(false);
    expect(Buffer.from(seal.open(sealed)).equals(plain)).toBe(true);
    const changed = Uint8Array.from(sealed);
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 0xff;
    expect(() => seal.open(changed)).toThrow(/CryptUnprotectData failed/);
  });
});
