import { describe, expect, it } from "vitest";
import { calculateDownloadVirtualWindow, getDownloadViewportOverscanRows } from "../src/renderer/views/downloads/download-virtualizer";
import { shouldAdvanceSmoothRenderWindow } from "../src/renderer/views/downloads/VirtualizedDownloadsBody";

const ROW_HEIGHT = 38;
const EXTRA_OVERSCAN_ROWS = 2;
const rows = Array.from({ length: 4000 }, (_, index) => ({ id: `${index}`, height: ROW_HEIGHT }));

function renderWindow(viewport: { scrollTop: number; viewportHeight: number }) {
  const window = calculateDownloadVirtualWindow(rows, {
    ...viewport,
    overscan: getDownloadViewportOverscanRows(viewport.viewportHeight) + EXTRA_OVERSCAN_ROWS
  });
  const first = window.rows[0];
  const last = window.rows[window.rows.length - 1];
  return {
    count: window.rows.length,
    bounds: { startIndex: window.startIndex, endIndex: window.endIndex, rowCount: rows.length, startTop: first.top, endBottom: last.top + last.height }
  };
}

describe("download scroll coverage", () => {
  it("retains buffered rows during small scroll movements and updates before coverage runs out", () => {
    const current = { scrollTop: 5000, viewportHeight: 900 };
    const { bounds } = renderWindow(current);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 5100 }, bounds)).toBe(false);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 4900 }, bounds)).toBe(false);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 5225 }, bounds)).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 4775 }, bounds)).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, viewportHeight: 480 }, bounds)).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 5100 }, { ...bounds, endBottom: 6100 })).toBe(true);
    expect(shouldAdvanceSmoothRenderWindow(current, { ...current, scrollTop: 4900 }, { ...bounds, startTop: 4800 })).toBe(true);
  });

  it.each([480, 900, 1440])("always covers a viewport of %i px while scrolling both ways without rendering the whole queue", (viewportHeight) => {
    let current = { scrollTop: 0, viewportHeight };
    let rendered = renderWindow(current);
    for (let step = 1; step <= 400; step += 1) {
      const next = { scrollTop: (step <= 200 ? step : 400 - step) * 120, viewportHeight };
      if (shouldAdvanceSmoothRenderWindow(current, next, rendered.bounds)) {
        current = next;
        rendered = renderWindow(current);
      }
      expect(rendered.bounds.startTop).toBeLessThanOrEqual(next.scrollTop);
      expect(rendered.bounds.endBottom).toBeGreaterThanOrEqual(next.scrollTop + viewportHeight);
      expect(rendered.count).toBeLessThan(75);
    }
  });

  it("falls back to the default viewport for unknown heights and bounds the buffer on tall windows", () => {
    expect(getDownloadViewportOverscanRows(Number.NaN)).toBe(10);
    expect(getDownloadViewportOverscanRows(4000)).toBe(14);
  });
});
