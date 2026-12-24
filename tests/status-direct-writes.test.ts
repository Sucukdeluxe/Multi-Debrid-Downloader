import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve(__dirname, "..", "src", "main");
const STATUS_FIELDS = "fullStatus|postProcessLabel|statusInfo|postProcess|extractProgress";
const ASSIGNMENT = new RegExp(`\\.(?:${STATUS_FIELDS})\\s*=(?!=|>)`);
const DELETION = new RegExp(`\\bdelete\\s+[\\w.!?\\[\\]]+\\.(?:${STATUS_FIELDS})\\b`);
const LITERAL = /\b(?:fullStatus|postProcessLabel):\s*["'`]/;
const TEXT_DECISION = /(?:fullStatus|postProcessLabel)[^;\n]*(?:\.(?:test|startsWith|includes|match)\(|(?:===|!==)\s*["'`])|\.test\([^)\n]*(?:fullStatus|postProcessLabel)/;

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entry.name.endsWith(".ts") ? [entryPath] : [];
  });
}

function offendingLines(pattern: RegExp, allowed: readonly string[]): string[] {
  return sourceFiles(sourceRoot).flatMap((filePath) => {
    const name = path.relative(sourceRoot, filePath).replace(/\\/g, "/");
    if (allowed.includes(name)) return [];
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/).flatMap((line, index) => pattern.test(line) ? [`${name}:${index + 1}: ${line.trim()}`] : []);
  });
}

describe("status fields have one writer", () => {
  it("assigns status fields only in item-status.ts", () => {
    expect(offendingLines(ASSIGNMENT, ["item-status.ts"])).toEqual([]);
    expect(offendingLines(DELETION, ["item-status.ts"])).toEqual([]);
  });

  it("builds no status texts by hand", () => {
    expect(offendingLines(LITERAL, [])).toEqual([]);
  });

  it("decides nothing by status texts", () => {
    expect(offendingLines(TEXT_DECISION, [])).toEqual([]);
  });
});
