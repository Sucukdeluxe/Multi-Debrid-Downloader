import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRarRepairMemoryForTests } from "../src/main/rar-repair-memory";
import { disposeFixtures } from "./support/manager-fixture";
import { PackageSimulation } from "./support/package-simulation";
import { createRepairEnvironment, type RepairEnvironment } from "./support/repair-environment";

vi.mock("node:child_process", async (importOriginal) => {
  const { withFakeRar } = await import("./support/fake-rar-tool");
  return withFakeRar(await importOriginal<typeof import("node:child_process")>());
});

const FIXED_SEEDS = [3, 6, 116, 237];

function chosenSeeds(): number[] {
  const range = /^(\d+)-(\d+)$/.exec(process.env.MDD_SIMULATION_SEEDS ?? "");
  if (!range) return FIXED_SEEDS;
  return Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, index) => Number(range[1]) + index);
}

let environment: RepairEnvironment;

beforeEach(() => {
  environment = createRepairEnvironment();
  resetRarRepairMemoryForTests();
});

afterEach(async () => {
  await disposeFixtures();
  environment.dispose();
});

describe("packages under random interruptions", () => {
  it.each(chosenSeeds())("come to an end without leftovers (seed %i)", async (seed) => {
    const { violations, history } = await new PackageSimulation(seed).run();
    expect(violations, `\n${history.join("\n")}\n`).toEqual([]);
  }, 120_000);
});
