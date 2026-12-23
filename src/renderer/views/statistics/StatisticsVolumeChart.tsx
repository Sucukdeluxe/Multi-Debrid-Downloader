import { memo, useMemo, useState, type ReactElement } from "react";
import { formatSpeed } from "../../../shared/speed-format";
import type { StatisticsChartBucket, StatisticsChartModel, StatisticsProviderRow } from "./statistics-model";

export interface StatisticsVolumeChartProps {
  chart: StatisticsChartModel;
  accounts: readonly StatisticsProviderRow[];
  highlightedAccountId: string | null;
  pinnedAccountId: string | null;
  onHighlightAccount: (accountId: string | null) => void;
  onTogglePinAccount: (accountId: string) => void;
}

const numberFormatter = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const integerFormatter = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });

function formatVolumeBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) {
    return `${Math.round(safe)} B`;
  }
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = safe / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${numberFormatter.format(value)} ${units[unitIndex]}`;
}

function niceAxisCeiling(maxBytes: number): number {
  if (maxBytes <= 0) {
    return 1024 * 1024 * 1024;
  }
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const unit = maxBytes >= gb ? gb : maxBytes >= mb ? mb : 1024;
  const raw = maxBytes / unit;
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, raw))));
  const normalized = raw / magnitude;
  let step = 1;
  if (normalized <= 1) step = 1;
  else if (normalized <= 1.2) step = 1.2;
  else if (normalized <= 1.5) step = 1.5;
  else if (normalized <= 2) step = 2;
  else if (normalized <= 2.5) step = 2.5;
  else if (normalized <= 3) step = 3;
  else if (normalized <= 4) step = 4;
  else if (normalized <= 5) step = 5;
  else if (normalized <= 6) step = 6;
  else if (normalized <= 8) step = 8;
  else step = 10;
  return Math.max(maxBytes, Math.ceil(step * magnitude * unit));
}

function shouldRenderXAxisLabel(index: number, count: number): boolean {
  if (count <= 8) return true;
  if (count <= 14) return index === 0 || index === count - 1 || index % 2 === 0;
  if (count <= 25) return index === 0 || index === count - 1 || index % 3 === 0;
  return index === 0 || index === count - 1 || index % 5 === 0;
}

export const StatisticsVolumeChart = memo(function StatisticsVolumeChart({
  chart,
  accounts,
  highlightedAccountId,
  pinnedAccountId,
  onHighlightAccount,
  onTogglePinAccount
}: StatisticsVolumeChartProps): ReactElement {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const activeAccountId = pinnedAccountId ?? highlightedAccountId;

  const { ceilingBytes, ticks } = useMemo(() => {
    const ceiling = niceAxisCeiling(chart.maxBucketBytes);
    return {
      ceilingBytes: ceiling,
      ticks: [1, 0.75, 0.5, 0.25, 0].map((ratio) => ({
        ratio,
        label: ratio === 0 ? "0" : formatVolumeBytes(ceiling * ratio)
      }))
    };
  }, [chart.maxBucketBytes]);

  const preparedBuckets = useMemo(() => chart.buckets.map((bucket) => ({
    bucket,
    totalPct: ceilingBytes > 0 && bucket.totalBytes > 0
      ? Math.max(1.5, Math.min(100, (bucket.totalBytes / ceilingBytes) * 100))
      : 0,
    orderedSegments: [...bucket.segments].reverse().map((segment) => ({
      segment,
      segWeight: bucket.totalBytes > 0
        ? Math.max(1, Math.round((segment.bytes / bucket.totalBytes) * 1000))
        : 1
    }))
  })), [ceilingBytes, chart.buckets]);

  const count = chart.buckets.length;
  const hoveredBucket: StatisticsChartBucket | null = hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < count
    ? chart.buckets[hoveredIndex]
    : null;
  const tooltipOnLeft = hoveredIndex !== null && count > 1 && hoveredIndex >= Math.ceil(count * 0.55);

  const legendItems = useMemo(
    () => accounts.filter((account) => account.bytes > 0 && account.color),
    [accounts]
  );

  const barMaxWidth = count > 24 ? 14 : count > 14 ? 20 : count > 8 ? 28 : 40;

  return (
    <div className="statistics-volume-chart">
      <div
        aria-label={chart.title}
        className="statistics-volume-stage"
        onMouseLeave={() => setHoveredIndex(null)}
        role="region"
      >
        <div className="statistics-volume-body">
          <div aria-hidden="true" className="statistics-volume-yaxis">
            {ticks.map((tick) => (
              <span className="statistics-volume-y-label" key={tick.ratio}>{tick.label}</span>
            ))}
          </div>

          <div className="statistics-volume-plot">
            <div aria-hidden="true" className="statistics-volume-gridlines">
              {ticks.map((tick) => (
                <div
                  className={tick.ratio === 0 ? "statistics-volume-gridline statistics-volume-gridline-base" : "statistics-volume-gridline"}
                  key={tick.ratio}
                />
              ))}
            </div>

            <div className="statistics-volume-columns">
              {preparedBuckets.map(({ bucket, totalPct, orderedSegments }, index) => {
                const isHovered = hoveredIndex === index;

                return (
                  <div
                    className={`statistics-volume-column${isHovered ? " statistics-volume-column-active" : ""}`}
                    key={bucket.key}
                    onMouseEnter={() => setHoveredIndex(index)}
                  >
                    <div
                      className="statistics-volume-stack"
                      style={{ height: `${totalPct}%`, maxWidth: `${barMaxWidth}px` }}
                    >
                      {orderedSegments.length > 0 ? orderedSegments.map(({ segment, segWeight }) => {
                        const dimmed = activeAccountId !== null && segment.accountId !== activeAccountId;
                        return (
                          <div
                            className={`statistics-volume-bar${dimmed ? " statistics-volume-bar-dimmed" : ""}`}
                            key={segment.accountId}
                            style={{ backgroundColor: segment.color, flexGrow: segWeight }}
                          />
                        );
                      }) : totalPct > 0 ? (
                        <div
                          className="statistics-volume-bar"
                          style={{ backgroundColor: "#3b82f6", flexGrow: 1 }}
                        />
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="statistics-volume-xaxis">
          <span aria-hidden="true" className="statistics-volume-xaxis-spacer" />
          <div className="statistics-volume-xlabels">
            {chart.buckets.map((bucket, index) => {
              const visible = shouldRenderXAxisLabel(index, count);
              const isHovered = hoveredIndex === index;
              return (
                <span
                  className={`statistics-volume-x-label${isHovered ? " statistics-volume-x-label-active" : ""}`}
                  key={bucket.key}
                >
                  {visible ? bucket.label : ""}
                </span>
              );
            })}
          </div>
        </div>

        {hoveredBucket && (
          <div
            className={`statistics-volume-tooltip${tooltipOnLeft ? " statistics-volume-tooltip-left" : " statistics-volume-tooltip-right"}`}
            role="status"
          >
            <div className="statistics-volume-tooltip-head">
              <strong>{hoveredBucket.fullLabel}</strong>
              <span>{formatVolumeBytes(hoveredBucket.totalBytes)}</span>
            </div>

            {(hoveredBucket.completedFiles !== null || hoveredBucket.averageSpeedBps !== null || (hoveredBucket.failedFiles ?? 0) > 0) && (
              <div className="statistics-volume-tooltip-meta">
                {hoveredBucket.completedFiles !== null && (
                  <span>{integerFormatter.format(hoveredBucket.completedFiles)} Dateien</span>
                )}
                {hoveredBucket.averageSpeedBps !== null && (
                  <span>{formatSpeed(hoveredBucket.averageSpeedBps)}</span>
                )}
                {hoveredBucket.failedFiles !== null && hoveredBucket.failedFiles > 0 && (
                  <span className="statistics-volume-tooltip-danger">
                    {integerFormatter.format(hoveredBucket.failedFiles)} Fehler
                  </span>
                )}
              </div>
            )}

            {hoveredBucket.segments.length > 0 ? (
              <div className="statistics-volume-tooltip-list">
                {hoveredBucket.segments.map((segment) => (
                  <div
                    className={`statistics-volume-tooltip-row${activeAccountId === segment.accountId ? " statistics-volume-tooltip-row-active" : ""}`}
                    key={segment.accountId}
                  >
                    <span className="statistics-color-swatch" style={{ backgroundColor: segment.color }} />
                    <span className="statistics-volume-tooltip-name">{segment.label}</span>
                    <span className="statistics-volume-tooltip-bytes">{formatVolumeBytes(segment.bytes)}</span>
                    <span className="statistics-volume-tooltip-share">{numberFormatter.format(segment.sharePercent)} %</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="statistics-volume-tooltip-empty">Keine Downloads in diesem Abschnitt</div>
            )}
          </div>
        )}
      </div>

      {legendItems.length > 0 && (
        <div aria-label="Account-Farblegende" className="statistics-volume-legend">
          {legendItems.map((account) => {
            const isPinned = pinnedAccountId === account.id;
            const isDimmed = activeAccountId !== null && activeAccountId !== account.id;
            return (
              <button
                className={`statistics-legend-item${isPinned ? " statistics-legend-item-pinned" : ""}${isDimmed ? " statistics-legend-item-dimmed" : ""}`}
                key={account.id}
                onClick={() => onTogglePinAccount(account.id)}
                onMouseEnter={() => onHighlightAccount(account.id)}
                onMouseLeave={() => onHighlightAccount(null)}
                type="button"
              >
                <span className="statistics-color-swatch" style={{ backgroundColor: account.color }} />
                <span>{account.displayLabel || account.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
