/**
 * The seal of a secret for a file of this user. Some files of the daemon hold the environment of a job, and that can hold
 * tokens. On Linux and macOS, the file mode 600 protects such a file. On Windows, a file has no such mode, so the Data
 * Protection API (DPAPI) encrypts the bytes with a key of the user. Another user, or a copy of the disk, cannot read them.
 */

/** A seal that only the same user on the same computer opens. */
export interface Seal {
  /** The name of the method, for example `dpapi`. */
  readonly name: string;
  /** This function encrypts bytes. It throws when the system refuses the call. */
  seal(plain: Uint8Array): Uint8Array;
  /** This function gives the bytes back. It throws for bytes that another user sealed, and for damaged bytes. */
  open(sealed: Uint8Array): Uint8Array;
}

/**
 * This function gives the seal of this platform. It gives `null` when the mode of the file is the protection: Linux and
 * macOS. On Windows, it rejects when the Data Protection API does not load. Then the caller must not write the secret.
 */
export async function userSeal(platform: NodeJS.Platform = process.platform): Promise<Seal | null> {
  if (platform !== "win32") return null;
  const { dpapiSeal } = await import("./windows-seal.ts");
  return dpapiSeal();
}
