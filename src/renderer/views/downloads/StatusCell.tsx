import { useRef, type PointerEvent as ReactPointerEvent, type FocusEvent as ReactFocusEvent, type ReactElement, type ReactNode } from "react";
import { isExtractPhase, type ItemStatusPhase } from "../../../shared/status-model";
import {
  formatItemStatus,
  formatPackageProgress,
  formatPackageStatus,
  formatSteadyItemStatus,
  formatSteadyPackageStatus,
  resolveItemStatus,
  shortItemStatusLabel,
  shortPackageStatusLabel,
  type PackageStatusSummary,
  type StatusTone
} from "../../../shared/status-format";
import type { AppLanguage, AudioStripSummary, DownloadItem } from "../../../shared/types";
import { formatAudioStripSummary } from "../../download-format";
import { withPlainDashes } from "../../message-text";
import { useStatusLanguage } from "../../status-language";

const LONG_LABEL_MIN_LENGTH = 17;

export interface StatusView {
  label: string;
  shortLabel: string;
  steadyLabel: string;
  steadyTitle: string;
  liveTitle: () => string;
  tone: StatusTone;
}

function isStatusVisible(item: DownloadItem, phase: ItemStatusPhase, sessionRunning: boolean): boolean {
  if (phase === "queued") return false;
  if (sessionRunning || (item.status !== "queued" && item.status !== "reconnect_wait")) return true;
  return phase === "package_stopped" || phase === "finished" || isExtractPhase(phase);
}

export function getItemStatusView(item: DownloadItem, sessionRunning: boolean, language: AppLanguage): StatusView {
  const info = resolveItemStatus(item);
  if (!isStatusVisible(item, info.phase, sessionRunning)) {
    const error = withPlainDashes(item.lastError.trim());
    return { label: "", shortLabel: "", steadyLabel: "", steadyTitle: error, liveTitle: () => error, tone: "neutral" };
  }
  const { label, tone } = formatItemStatus(item, language);
  const steady = formatSteadyItemStatus(item, language);
  return {
    label,
    shortLabel: shortItemStatusLabel(info, language),
    steadyLabel: steady.label,
    steadyTitle: steady.tooltip,
    liveTitle: () => formatItemStatus(item, language, Date.now()).tooltip,
    tone
  };
}

export function getPackageStatusView(summary: PackageStatusSummary, audio: AudioStripSummary | undefined, language: AppLanguage): StatusView {
  const { label, tone, tooltip } = formatPackageStatus(summary, language);
  const steady = formatSteadyPackageStatus(summary, language);
  const audioText = audio ? formatAudioStripSummary(audio, language) : undefined;
  const withAudio = (title: string): string => [title, audioText?.text, audioText?.tooltip].filter(Boolean).join("\n");
  return {
    label,
    shortLabel: shortPackageStatusLabel(summary, language),
    steadyLabel: steady.label,
    steadyTitle: withAudio(steady.tooltip),
    liveTitle: () => withAudio(tooltip),
    tone
  };
}

function writeTitle(element: HTMLElement, title: string): void {
  if (title) element.title = title;
  else element.removeAttribute("title");
}

interface HoverTitleProps {
  title: string | undefined;
  onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
}

function useHoverTitle(steadyTitle: string, liveTitle: () => string): HoverTitleProps {
  const heldTitleRef = useRef<string | null>(null);
  const hold = (event: { currentTarget: HTMLElement }): void => {
    if (heldTitleRef.current !== null) return;
    heldTitleRef.current = liveTitle();
    writeTitle(event.currentTarget, heldTitleRef.current);
  };
  const release = (event: { currentTarget: HTMLElement }): void => {
    heldTitleRef.current = null;
    writeTitle(event.currentTarget, steadyTitle);
  };
  return {
    title: (heldTitleRef.current ?? steadyTitle) || undefined,
    onPointerEnter: hold,
    onPointerLeave: release,
    onFocus: hold,
    onBlur: release
  };
}

export function StatusCell({ view }: { view: StatusView }): ReactElement {
  const hoverTitle = useHoverTitle(view.steadyTitle, view.liveTitle);
  const hasShortLabel = view.shortLabel !== view.label;
  const variant = hasShortLabel ? ` has-compact-variant${view.label.length >= LONG_LABEL_MIN_LENGTH ? " is-long-label" : ""}` : "";
  return (
    <span aria-label={view.steadyLabel || undefined} className={`downloads-cell downloads-status-cell is-tone-${view.tone}${variant}`} data-i18n-ignore="true" {...hoverTitle}>
      <span aria-hidden="true" className="downloads-status-full">{view.label}</span>
      {hasShortLabel ? <span aria-hidden="true" className="downloads-status-compact">{view.shortLabel}</span> : null}
    </span>
  );
}

export function ItemStatusCell({ item, sessionRunning }: { item: DownloadItem; sessionRunning: boolean }): ReactElement {
  return <StatusCell view={getItemStatusView(item, sessionRunning, useStatusLanguage())} />;
}

export function PackageProgressCell({ children, summary }: { children: ReactNode; summary: PackageStatusSummary }): ReactElement {
  const language = useStatusLanguage();
  const hoverTitle = useHoverTitle("", () => formatPackageProgress(summary, language));
  return <span className="downloads-cell downloads-progress-cell" data-i18n-ignore="true" {...hoverTitle}>{children}</span>;
}
