import { memo, useCallback, useEffect, useState, type ReactElement, type ReactNode } from "react";
import type {
  StatisticsMetric,
  StatisticsProviderScope,
  StatisticsRange,
  StatisticsViewModel
} from "./statistics-model";
import { StatisticsVolumeChart } from "./StatisticsVolumeChart";
import { SlidingSelection } from "../../ui/SlidingSelection";
import { formatSpeed } from "../../../shared/speed-format";
import { EMPTY_VALUE } from "../../empty-value";
import "./statistics.css";

export interface StatisticsViewActions {
  onRangeChange: (range: StatisticsRange) => void;
  onResetSession: () => void;
  onResetAll: () => void;
  onResetErrors: () => void;
}

export interface StatisticsViewProps {
  model: StatisticsViewModel;
  actions: StatisticsViewActions;
  chart: ReactNode;
}

const rangeItems: Array<{ id: StatisticsRange; label: string }> = [
  { id: "session", label: "Sitzung" },
  { id: "today", label: "Heute" },
  { id: "last24", label: "Letzte 24 Stunden" },
  { id: "week", label: "Sieben Tage" },
  { id: "month", label: "30 Tage" },
  { id: "all", label: "Gesamt" }
];

const numberFormatter = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

function formatBytes(bytes: number, maximumUnitIndex = Number.POSITIVE_INFINITY): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) {
    return `${Math.round(safe)} B`;
  }
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = safe / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1 && unitIndex < maximumUnitIndex) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${numberFormatter.format(value)} ${units[unitIndex]}`;
}

function formatMetric(metric: StatisticsMetric, kind: "bytes" | "count" | "percent" | "speed"): string {
  if (!metric.available || metric.value === null) {
    return EMPTY_VALUE;
  }
  if (kind === "bytes") {
    return formatBytes(metric.value, 2);
  }
  if (kind === "speed") {
    return formatSpeed(metric.value);
  }
  if (kind === "percent") {
    return `${numberFormatter.format(metric.value)} %`;
  }
  return numberFormatter.format(metric.value);
}

function providerScopeLabel(scope: StatisticsProviderScope | null): string {
  if (scope === "current-queue") {
    return "Aktuelle Queue";
  }
  if (scope === "today") {
    return "Heute";
  }
  if (scope === "last24") {
    return "Letzte 24 Stunden";
  }
  if (scope === "week") {
    return "Sieben Tage";
  }
  if (scope === "month") {
    return "30 Tage";
  }
  if (scope === "all") {
    return "Gesamt";
  }
  return "Nicht verfügbar";
}

function emptyProviderMessage(model: StatisticsViewModel): string {
  if (model.coverage === "unavailable") {
    return model.message;
  }
  if (model.providerScope === "today") {
    return "Heute wurden noch keine Providerbytes erfasst.";
  }
  if (model.providerScope === "last24") {
    return "In den vergangenen 24 Stunden wurde noch kein Account-Traffic erfasst.";
  }
  if (model.providerScope === "week" || model.providerScope === "month") {
    return "In diesem Zeitraum wurden noch keine Providerwerte erfasst.";
  }
  if (model.providerScope === "all") {
    return "Noch keine gespeicherten Providerbytes vorhanden.";
  }
  return "In der aktuellen Queue sind noch keine Providerwerte vorhanden.";
}

const StatisticsMetricCard = memo(function StatisticsMetricCard({
  label,
  metric,
  kind
}: {
  label: string;
  metric: StatisticsMetric;
  kind: "bytes" | "count" | "percent" | "speed";
}): ReactElement {
  return (
    <article className={`statistics-kpi${metric.tone === "danger" ? " statistics-kpi-danger" : ""}`}>
      <span className="statistics-kpi-label">{label}</span>
      <strong className="statistics-kpi-value">{formatMetric(metric, kind)}</strong>
      <span className="statistics-kpi-source">{metric.sourceLabel}</span>
    </article>
  );
}, (prev, next) => (
  prev.label === next.label
  && prev.kind === next.kind
  && prev.metric.value === next.metric.value
  && prev.metric.available === next.metric.available
  && prev.metric.sourceLabel === next.metric.sourceLabel
  && prev.metric.tone === next.metric.tone
));

export function StatisticsSidebar({ model, actions }: Pick<StatisticsViewProps, "model" | "actions">): ReactElement {
  return (
    <nav aria-label="Statistik-Zeitraum" className="statistics-sidebar" data-visual-region="statistics-sidebar">
      <strong className="statistics-sidebar-heading">Zeitraum</strong>
      <SlidingSelection activeKey={model.range} axis="vertical" className="statistics-range-list">
        {rangeItems.map((item) => (
          <button
            aria-current={model.range === item.id ? "page" : undefined}
            className={`statistics-range${model.range === item.id ? " statistics-range-active" : ""}`}
            data-sliding-selection-active={model.range === item.id}
            data-sliding-selection-item="true"
            key={item.id}
            onClick={() => actions.onRangeChange(item.id)}
            type="button"
          >{item.label}</button>
        ))}
      </SlidingSelection>
      <p className="statistics-sidebar-message">{model.message}</p>
    </nav>
  );
}

export function StatisticsSidebarStatus({ model }: Pick<StatisticsViewProps, "model">): ReactElement | null {
  const metrics = model.metrics;
  const rows = [
    metrics.downloadedBytes.available ? `Daten: ${formatMetric(metrics.downloadedBytes, "bytes")}` : null,
    metrics.files.available ? `Dateien: ${formatMetric(metrics.files, "count")}` : null,
    metrics.successRate.available ? `Erfolg: ${formatMetric(metrics.successRate, "percent")}` : null,
    metrics.errors.available ? `Fehler: ${formatMetric(metrics.errors, "count")}` : null,
    model.providerScope ? `${model.usageKind === "accounts" ? "Accounts" : "Provider"}: ${numberFormatter.format(model.providers.length)}` : null
  ].filter((value): value is string => value !== null);
  if (rows.length === 0) {
    return null;
  }
  return (
    <div className="statistics-sidebar-status">
      {rows.map((row) => <span key={row}>{row}</span>)}
    </div>
  );
}

const StatisticsDetailGrid = memo(function StatisticsDetailGrid({
  model,
  chart
}: Pick<StatisticsViewProps, "model" | "chart">): ReactElement {
  const [highlightedAccountId, setHighlightedAccountId] = useState<string | null>(null);
  const [pinnedAccountId, setPinnedAccountId] = useState<string | null>(null);

  useEffect(() => {
    setHighlightedAccountId(null);
    setPinnedAccountId(null);
  }, [model.range]);

  const activeAccountId = pinnedAccountId ?? highlightedAccountId;
  const togglePinAccount = useCallback((accountId: string): void => {
    setPinnedAccountId((prev) => (prev === accountId ? null : accountId));
  }, []);

  const usageHeading = model.usageKind === "accounts" ? "Accounts" : "Provider";
  const usageColumnHeading = model.usageKind === "accounts" ? "Account" : "Provider";
  const showInteractiveChart = model.chart.kind === "volume";

  return (
    <div className="statistics-detail-grid">
      <section className="statistics-chart" data-visual-region="statistics-chart">
        <div className="statistics-section-heading">
          <h3>{model.chart.title}</h3>
          <span>{model.chart.subtitle}</span>
        </div>
        <div className="statistics-chart-canvas">
          {showInteractiveChart ? (
            <StatisticsVolumeChart
              accounts={model.providers}
              chart={model.chart}
              highlightedAccountId={highlightedAccountId}
              onHighlightAccount={setHighlightedAccountId}
              onTogglePinAccount={togglePinAccount}
              pinnedAccountId={pinnedAccountId}
            />
          ) : chart}
        </div>
      </section>

      <section className="statistics-providers">
        <div className="statistics-section-heading">
          <h3>{usageHeading}</h3>
          <span>{providerScopeLabel(model.providerScope)}</span>
        </div>
        <div aria-label={`${usageColumnHeading}-Nutzung`} className="statistics-provider-table" role="table">
          <div className="statistics-provider-header" role="row">
            <span role="columnheader">{usageColumnHeading}</span>
            <span role="columnheader">Daten</span>
            <span role="columnheader">Ergebnisse</span>
          </div>
          <div className="statistics-provider-body" role="rowgroup">
            {model.providers.length > 0 ? model.providers.map((provider) => {
              const isPinned = pinnedAccountId === provider.id;
              const isDimmed = showInteractiveChart && activeAccountId !== null && activeAccountId !== provider.id;
              const showShare = model.providers.length > 1 && typeof provider.sharePercent === "number" && provider.sharePercent > 0;
              return (
                <div
                  className={`statistics-provider-row${showInteractiveChart ? " statistics-provider-row-interactive" : ""}${isPinned ? " statistics-provider-row-pinned" : ""}${isDimmed ? " statistics-provider-row-dimmed" : ""}`}
                  key={provider.id}
                  onClick={showInteractiveChart ? () => togglePinAccount(provider.id) : undefined}
                  onMouseEnter={showInteractiveChart ? () => setHighlightedAccountId(provider.id) : undefined}
                  onMouseLeave={showInteractiveChart ? () => setHighlightedAccountId(null) : undefined}
                  role="row"
                >
                  <span className="statistics-provider-identity" role="cell">
                    {provider.color && (
                      <span className="statistics-color-swatch statistics-color-swatch-row" style={{ backgroundColor: provider.color }} />
                    )}
                    <span className="statistics-provider-label-stack">
                      <span className="statistics-provider-name">{provider.displayLabel || provider.label}</span>
                      {provider.sublabel && <span className="statistics-provider-sublabel">{provider.sublabel}</span>}
                    </span>
                  </span>
                  <span className="statistics-provider-bytes" role="cell">
                    <span>{formatBytes(provider.bytes)}</span>
                    {showShare && (
                      <span className="statistics-provider-share">{numberFormatter.format(provider.sharePercent!)} %</span>
                    )}
                  </span>
                  <span className={provider.failed && provider.failed > 0 ? "statistics-provider-errors" : undefined} role="cell">
                    {provider.completed === null || provider.failed === null
                      ? EMPTY_VALUE
                      : `${numberFormatter.format(provider.completed)} fertig · ${numberFormatter.format(provider.failed)} Fehler`}
                  </span>
                </div>
              );
            }) : (
              <div className="statistics-provider-empty" role="row">
                <span aria-colspan={3} role="cell">{emptyProviderMessage(model)}</span>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}, (prev, next) => (
  prev.model === next.model && (next.model.chart.kind === "volume" || prev.chart === next.chart)
));

export function StatisticsContent({ model, actions, chart }: StatisticsViewProps): ReactElement {
  return (
    <section aria-label="Statistik-Dashboard" className="statistics-content">
      <header className="statistics-heading">
        <div>
          <h2>Statistiken</h2>
          <p>{model.message}</p>
        </div>
        <div aria-label="Statistiken zurücksetzen" className="statistics-reset-actions">
          <button className="statistics-reset" onClick={actions.onResetSession} type="button">Sitzung zurücksetzen</button>
          <button className="statistics-reset" onClick={actions.onResetAll} type="button">Gesamt zurücksetzen</button>
          <button
            className="statistics-reset statistics-reset-danger"
            disabled={!model.errorResetAvailable}
            onClick={actions.onResetErrors}
            type="button"
          >Fehler zurücksetzen</button>
        </div>
      </header>

      <div className="statistics-kpis" data-visual-region="statistics-kpis">
        <StatisticsMetricCard kind="bytes" label="Datenmenge" metric={model.metrics.downloadedBytes} />
        <StatisticsMetricCard kind="count" label="Dateien" metric={model.metrics.files} />
        <StatisticsMetricCard kind="percent" label="Erfolgsquote" metric={model.metrics.successRate} />
        <StatisticsMetricCard kind="speed" label="Durchschnitt" metric={model.metrics.averageSpeedBps} />
        <StatisticsMetricCard kind="count" label="Fehler" metric={model.metrics.errors} />
      </div>

      <StatisticsDetailGrid chart={chart} model={model} />
    </section>
  );
}

export function StatisticsView({ model, actions, chart }: StatisticsViewProps): ReactElement {
  return (
    <div className="statistics-composed-view">
      <StatisticsSidebar actions={actions} model={model} />
      <StatisticsContent actions={actions} chart={chart} model={model} />
    </div>
  );
}
