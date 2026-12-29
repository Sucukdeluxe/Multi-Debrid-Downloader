import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { selectRarRepairPasswords, withRecoveredRar } from "../src/main/rar-recovery";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function createUnencryptedRar4WithRecoveryRecord(dir: string, name: string): Promise<string> {
  const filePath = path.join(dir, name);
  const header = Buffer.alloc(64);
  Buffer.from("526172211a0700", "hex").copy(header, 0);
  header[9] = 0x73;
  header.writeUInt16LE(0x40, 10);
  await fs.writeFile(filePath, header);
  return filePath;
}

it("aborts a stalled RAR recovery attempt once totalTimeoutMs expires and cleans temp dir", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-rr-timeout-"));
  roots.push(root);
  const archive = await createUnencryptedRar4WithRecoveryRecord(root, "broken.part1.rar");
  let sawAbort = false;
  let capturedDest = "";

  await expect(
    withRecoveredRar(
      archive,
      [archive],
      async (_source, destination, recoverySignal) => {
        capturedDest = destination;
        await new Promise<void>((_resolve, reject) => {
          recoverySignal?.addEventListener("abort", () => {
            sawAbort = true;
            reject(new Error("aborted:extract"));
          }, { once: true });
        });
      },
      async () => "ok",
      undefined,
      ["", "pw1", "pw2"],
      1_500
    )
  ).rejects.toThrow(/timed out/i);

  expect(sawAbort).toBe(true);
  expect(capturedDest).toBeTruthy();
  await expect(fs.stat(path.dirname(capturedDest))).rejects.toThrow();
});

it("selects only empty password for unencrypted recovery header instead of all candidates", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mdd-rr-pw-"));
  roots.push(root);
  const archive = await createUnencryptedRar4WithRecoveryRecord(root, "plain.part1.rar");

  const passwords = await selectRarRepairPasswords(archive, ["", "serienfans.org", "serienjunkies.org", "other"]);
  expect(passwords).toEqual([""]);
});
