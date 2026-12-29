import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(__dirname, "../src");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(target);
    return /\.(?:ts|tsx|html)$/.test(entry.name) ? [target] : [];
  });
}

describe("German texts in the source", () => {
  it("contain no umlaut that replaced a plain 'ue' after a vowel or q", () => {
    const wrong = sourceFiles(SOURCE_ROOT).flatMap((file) =>
      [...fs.readFileSync(file, "utf8").matchAll(/\p{L}*[aeoq]ü\p{L}*/giu)].map((match) => `${path.relative(SOURCE_ROOT, file)}: ${match[0]}`));

    expect(wrong).toEqual([]);
  });
});
