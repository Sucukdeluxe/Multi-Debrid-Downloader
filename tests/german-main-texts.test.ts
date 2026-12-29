import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(__dirname, "../src/main");
const TRANSCRIBED = /(?:ge|be)pr(?:ue|u)ft|pruef|g(?:ue)ltig|ungultig|\bfuer\b|verf(?:ue)gbar|ueber(?:s|p)|\bueber\b|naechst|tempor(?:ae)r|moeglich|koennen|waehl|groess|\bgross\b|eintraeg|stuerz|vollstaendig|ausgesch(?:oe|o)pft|loesch|oeffn|zurueck|waehrend|schluess|verdaechtig|aender|haeng|spaeter|laeuft/i;
const FOREIGN_TEXT_TO_RECOGNISE = new Set(["zip-eintrag verdaechtig gross"]);

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

function writtenTexts(): Array<{ place: string; text: string }> {
  return sourceFiles(SOURCE_ROOT).flatMap((file) => {
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const found: Array<{ place: string; text: string }> = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push({ place: `${path.relative(SOURCE_ROOT, file)}:${line}`, text: node.text });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });
}

describe("texts of the main process", () => {
  const texts = writtenTexts();

  it("are written with real umlauts", () => {
    expect(texts.length).toBeGreaterThan(5000);
    expect(texts.filter(({ text }) => TRANSCRIBED.test(text) && !FOREIGN_TEXT_TO_RECOGNISE.has(text))).toEqual([]);
  });

  it("are written without long dashes", () => {
    expect(texts.filter(({ text }) => /[—–]/.test(text))).toEqual([]);
  });
});
