import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatHosterLabel, summarizeHosterLabels } from "../src/renderer/download-format";
import { buildCollectorWorkspaceViewModel } from "../src/renderer/views/collector/collector-model";
import { CollectorContent, type CollectorViewActions } from "../src/renderer/views/collector/CollectorView";
import type { CollectorPackage } from "../src/shared/collector";

const summarize = (...hosters: string[]) => {
  const summary = summarizeHosterLabels(hosters.map(formatHosterLabel));
  return { shown: summary.shown.map((label) => label.title), hidden: summary.hiddenCount, title: summary.title };
};

function mixedPackage(hosters: string[]): CollectorPackage {
  return {
    id: "mixed",
    name: "Paket",
    nameSource: "explicit",
    addedAt: 1_000,
    links: hosters.map((hoster, index) => ({
      id: `link-${index}`,
      url: `https://${hoster}.test/${index}`,
      fileName: `file-${index}.bin`,
      fileSizeBytes: null,
      hoster,
      availability: "unknown" as const,
      status: "unknown" as const,
      addedAt: 1_000
    }))
  };
}

function packageHosterCell(hosters: string[]): string {
  const html = renderToStaticMarkup(<CollectorContent actions={{} as CollectorViewActions} model={buildCollectorWorkspaceViewModel([mixedPackage(hosters)], "all", "", false, [], ["mixed"], "", false)} />);
  return html.match(/<span class="collector-hoster-cell"[^>]*>.*?(?=<span class="collector-status-cell)/s)?.[0] ?? "";
}

describe("hoster column of a package", () => {
  it("shows up to three known hosters completely", () => {
    expect(summarize("rapidgator", "ddownload", "1fichier")).toEqual({ shown: ["RapidGator", "DDownload", "1Fichier"], hidden: 0, title: "RapidGator, DDownload, 1Fichier" });
  });

  it("shows a single unknown hoster by its name", () => {
    expect(summarize("youtube")).toEqual({ shown: ["youtube"], hidden: 0, title: "youtube" });
  });

  it("shows known hosters first and counts the others", () => {
    expect(summarize("youtube", "rapidgator", "reddit", "ddownload", "1fichier")).toEqual({
      shown: ["RapidGator", "DDownload"],
      hidden: 3,
      title: "youtube, RapidGator, reddit, DDownload, 1Fichier"
    });
  });

  it("shows only one name when no known hoster is included", () => {
    expect(summarize("cloudapp", "youtube", "reddit")).toEqual({ shown: ["cloudapp"], hidden: 2, title: "cloudapp, youtube, reddit" });
  });

  it("handles a package without a hoster", () => {
    expect(summarize()).toEqual({ shown: [], hidden: 0, title: "" });
  });

  it("puts one name and the number of other hosters into the collector instead of all names on top of each other", () => {
    const cell = packageHosterCell(["reddit", "youtube", "youtube", "cloudapp", "discord", "facebook", "real-debrid", "bayfiles"]);
    expect(cell.match(/collector-hoster-label/g)).toHaveLength(1);
    expect(cell).toContain(">youtube<");
    expect(cell).toContain(">+6<");
    expect(cell).toContain('title="youtube, reddit, cloudapp, discord, facebook, real-debrid, bayfiles"');
  });
});
