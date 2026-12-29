import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { EMPTY_VALUE } from "../src/renderer/empty-value";
import { formatAudioStripSummary } from "../src/renderer/download-format";
import { translateUiText } from "../src/renderer/i18n";
import { withPlainDashes } from "../src/renderer/message-text";
import { mountApp, mountedAppAvailable, waitUntil } from "./support/mounted-app";

const SAME_IN_BOTH_LANGUAGES = new Set(["Updates"]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(tsx?|css|html)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function shownTexts(root: ts.Node): string[] {
  const texts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) && node.text.trim()) texts.push(node.text.trim());
    if (ts.isJsxAttribute(node) && ["aria-label", "title", "placeholder"].includes(node.name.getText()) && node.initializer && ts.isStringLiteral(node.initializer)) texts.push(node.initializer.text);
    if (ts.isPropertyAssignment(node) && node.name.getText() === "label" && ts.isStringLiteral(node.initializer)) texts.push(node.initializer.text);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return texts;
}

function componentTexts(name: string): string[] {
  let component: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === name) component = node;
    else ts.forEachChild(node, visit);
  };
  visit(parse("src/renderer/App.tsx"));
  if (!component) throw new Error(`Component not found: ${name}`);
  return shownTexts(component);
}

function extractionRefusals(): string[] {
  const reasons: string[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) && node.text.includes(" ")) reasons.push(node.text);
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node, method: string): void => {
    if (method === "explainMissingArchive" && ts.isReturnStatement(node)) collect(node);
    if (method === "requestExtraction" && ts.isCallExpression(node) && node.expression.getText() === "refuse") node.arguments.forEach(collect);
    ts.forEachChild(node, (child) => visit(child, ts.isMethodDeclaration(node) ? node.name.getText() : method));
  };
  visit(parse("src/main/download-manager.ts"), "");
  return reasons;
}

describe("texts of the interface", () => {
  it("contain no em or en dash", () => {
    const withDash = [...sourceFiles("src/renderer"), ...sourceFiles("src/preload"), "src/shared/preload-api.ts"]
      .filter((file) => /[\u2013\u2014]/.test(readFileSync(file, "utf8")));
    expect(withDash).toEqual([]);
  });

  it("mark an empty cell with a hyphen", () => {
    expect(EMPTY_VALUE).toBe("-");
  });

  it.each(["AppMenuBar", "AppAvatarMenu"])("of %s are available in both languages", (component) => {
    const texts = componentTexts(component).filter((text) => !/^(MB\/s|Ctrl\+|\W+$)/.test(text));
    expect(texts.length).toBeGreaterThan(2);
    expect(texts.filter((text) => translateUiText(text, "en") === text && !SAME_IN_BOTH_LANGUAGES.has(text))).toEqual([]);
    expect(texts.map((text) => translateUiText(translateUiText(text, "en"), "de"))).toEqual(texts);
  });

  it.each([
    ["Strg+L", "Ctrl+L"],
    ["Strg+Q", "Ctrl+Q"],
    ["Strg+Umschalt+R", "Ctrl+Shift+R"]
  ])("name the shortcut %s in both languages", (german, english) => {
    expect(translateUiText(german, "en")).toBe(english);
    expect(translateUiText(english, "de")).toBe(german);
    expect(translateUiText(german, "de")).toBe(german);
    expect(translateUiText(english, "en")).toBe(english);
  });

  it("explain every reason why an extraction was not started in both languages", () => {
    const reasons = extractionRefusals();
    expect(reasons).toContain("Das Paket wird bereits verarbeitet");
    expect(new Set(reasons).size).toBeGreaterThanOrEqual(7);
    expect(reasons.filter((reason) => translateUiText(reason, "en") === reason)).toEqual([]);
    expect(reasons.map((reason) => translateUiText(translateUiText(reason, "en"), "de"))).toEqual(reasons);
  });

  it("say that no file was processed instead of ending with a dash", () => {
    const summary = { remuxed: 0, keptSingle: 0, skippedNoGerman: 0, skippedNoTool: 0, failed: 0, files: [] } as unknown as Parameters<typeof formatAudioStripSummary>[0];
    expect(formatAudioStripSummary(summary, "de").text).toBe("Tonspur: keine Datei bearbeitet");
    expect(formatAudioStripSummary(summary, "en").text).toBe("Audio: no file processed");
  });

  it("show stored and incoming messages with plain dashes", () => {
    expect(withPlainDashes("Tageslimit erreicht \u2014 bis zum Tagesreset gesperrt")).toBe("Tageslimit erreicht - bis zum Tagesreset gesperrt");
    expect(withPlainDashes("Backup wiederhergestellt \u2013 App startet neu")).toBe("Backup wiederhergestellt - App startet neu");
    expect(withPlainDashes("1\u20133 Dateien")).toBe("1-3 Dateien");
    expect(withPlainDashes("Ohne Strich - fertig")).toBe("Ohne Strich - fertig");
  });

  it.each([
    ["1-46 von 46", "1-46 of 46"],
    ["1-500 von 12.000", "1-500 of 12,000"],
    ["0 von 0", "0 of 0"]
  ])("translate the range %s in both directions", (german, english) => {
    expect(translateUiText(german, "en")).toBe(english);
    expect(translateUiText(english, "de")).toBe(german);
  });

  it.each([
    ["Soll Real-Debrid (nutzer) wirklich entfernt werden?", "Do you really want to remove Real-Debrid (nutzer)?"],
    ["Sollen die ausgewählten 3 Accounts wirklich entfernt werden?", "Do you really want to remove the 3 selected accounts?"],
    ["Fortschritt Spaltenbreite ändern", "Resize column Progress"],
    ["Real-Debrid (älter / ohne Account-Split)", "Real-Debrid (older / without account split)"],
    ["[Aktiv] Hoch", "[Active] High"],
    ["vor 1 Tag", "1 day ago"],
    ["vor 136 Tagen", "136 days ago"],
    ["Provider-Nutzung", "Provider usage"],
    ["Account-Nutzung", "Account usage"],
    ["Teilweise", "Partial"],
    ["Bereiche", "Sections"],
    ["Zustand", "State"]
  ])("translate %s in both directions", (german, english) => {
    expect(translateUiText(german, "en")).toBe(english);
    expect(translateUiText(english, "de")).toBe(german);
  });
});

describe.skipIf(!mountedAppAvailable)("the English interface", () => {
  it("also names the bandwidth chart in English", async () => {
    const view = await mountApp(({ snapshot }) => { snapshot.settings.language = "en"; });
    try {
      view.openView("Statistics");
      await waitUntil(() => view.host.querySelector(".bandwidth-chart-container canvas") !== null, "the chart");
      await waitUntil(() => view.host.querySelector(".bandwidth-chart-container canvas")?.getAttribute("aria-label") === "Bandwidth history for the last 60 seconds", "the English name");
    } finally {
      view.dispose();
    }
  });
});
