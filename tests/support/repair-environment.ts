import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { resetFakeRar } from "./fake-rar-tool";

export interface Gate {
  promise: Promise<void>;
  open: () => void;
}

export function createGate(): Gate {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

export interface RepairEnvironment {
  tempDir: string;
  leftovers: () => string[];
  dispose: () => void;
}

export function createRepairEnvironment(): RepairEnvironment {
  resetFakeRar();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mdd-repair-env-"));
  const tempDir = path.join(root, "temp");
  const rar = path.join(root, "programs", "WinRAR", "Rar.exe");
  fs.mkdirSync(tempDir);
  fs.mkdirSync(path.dirname(rar), { recursive: true });
  fs.writeFileSync(rar, "");
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, tempDir);
  vi.stubEnv("ProgramFiles", path.join(root, "programs"));
  vi.stubEnv("RD_EXTRACT_BACKEND", "legacy");
  return {
    tempDir,
    leftovers: () => fs.readdirSync(tempDir).filter((name) => name.startsWith("mdd-rar-")),
    dispose: () => {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}
