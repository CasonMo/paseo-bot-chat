import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as connection from "../server/connection";

let home: string | null = null;
afterEach(async () => { if (home) await rm(home, { recursive: true, force: true }); home = null; });

describe("local daemon connection", () => {
  it("never sends the local credential to a nonlocal endpoint", () => {
    expect(typeof connection.isLocalDaemonTarget).toBe("function");
    expect(connection.isLocalDaemonTarget("127.0.0.1:6767")).toBe(true);
    expect(connection.isLocalDaemonTarget("localhost:6767")).toBe(true);
    expect(connection.isLocalDaemonTarget("https://example.com")).toBe(false);
    expect(connection.isLocalDaemonTarget("localhost.example.com:6767")).toBe(false);
  });
  it("uses the current local credential and supports installations without one", async () => {
    home = await mkdtemp(join(tmpdir(), "paseo-connection-"));
    expect(typeof connection.localDaemonCredential).toBe("function");
    expect(await connection.localDaemonCredential(home)).toBeUndefined();
    await writeFile(join(home, "local-credential"), "example-credential\n");
    expect(await connection.localDaemonCredential(home)).toBe("example-credential");
  });
});
