import { createElement, memo, useEffect, useLayoutEffect, useRef, type HTMLAttributes, type ReactElement, type ReactNode } from "react";

const useSelectionLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export interface SlidingSelectionProps extends HTMLAttributes<HTMLElement> {
  activeKey: string;
  as?: "div" | "nav";
  axis: "horizontal" | "vertical";
  children: ReactNode;
}

export function scheduleSelectionLayout(
  hasPosition: boolean,
  frame: number,
  apply: () => void,
  requestFrame: (callback: FrameRequestCallback) => number = requestAnimationFrame,
  cancelFrame: (frame: number) => void = cancelAnimationFrame,
  enableTransitions: () => void = () => {}
): number {
  if (!hasPosition) {
    apply();
    return requestFrame(enableTransitions);
  }
  cancelFrame(frame);
  return requestFrame(apply);
}

export function scheduleSelectionTransitions(
  enabled: boolean,
  frame: number,
  enable: () => void,
  requestFrame: (callback: FrameRequestCallback) => number = requestAnimationFrame,
  cancelFrame: (frame: number) => void = cancelAnimationFrame
): number {
  if (enabled) return frame;
  if (frame) cancelFrame(frame);
  return requestFrame(enable);
}

export const SlidingSelection = memo(function SlidingSelection({ activeKey, as = "div", axis, children, className = "", ...attributes }: SlidingSelectionProps): ReactElement {
  const ref = useRef<HTMLElement>(null);
  const hasPositionRef = useRef(false);
  const transitionsEnabledRef = useRef(false);

  useSelectionLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let frame = 0;
    let transitionFrame = 0;
    let lastX = Number.NaN;
    let lastY = Number.NaN;
    let lastW = Number.NaN;
    let lastH = Number.NaN;
    const applyLayout = (): void => {
      const active = element.querySelector<HTMLElement>('[data-sliding-selection-active="true"]');
      if (!active) {
        if (lastW !== 0 || lastH !== 0) {
          lastW = 0;
          lastH = 0;
          element.style.setProperty("--ui-sliding-selection-width", "0px");
          element.style.setProperty("--ui-sliding-selection-height", "0px");
        }
        return;
      }
      const containerRect = element.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const nextX = activeRect.left - containerRect.left - element.clientLeft + element.scrollLeft;
      const nextY = activeRect.top - containerRect.top - element.clientTop + element.scrollTop;
      const nextW = activeRect.width;
      const nextH = activeRect.height;
      if (nextX !== lastX || nextY !== lastY || nextW !== lastW || nextH !== lastH) {
        lastX = nextX;
        lastY = nextY;
        lastW = nextW;
        lastH = nextH;
        element.style.setProperty("--ui-sliding-selection-x", `${nextX}px`);
        element.style.setProperty("--ui-sliding-selection-y", `${nextY}px`);
        element.style.setProperty("--ui-sliding-selection-width", `${nextW}px`);
        element.style.setProperty("--ui-sliding-selection-height", `${nextH}px`);
      }
      hasPositionRef.current = true;
    };
    const sync = (): void => {
      if (!hasPositionRef.current || !transitionsEnabledRef.current) {
        applyLayout();
        transitionFrame = scheduleSelectionTransitions(transitionsEnabledRef.current, transitionFrame, () => {
          if (!hasPositionRef.current) return;
          transitionsEnabledRef.current = true;
          element.style.setProperty("--ui-sliding-selection-duration", "420ms");
        });
        return;
      }
      frame = scheduleSelectionLayout(hasPositionRef.current, frame, applyLayout);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(element);
    element.querySelectorAll<HTMLElement>('[data-sliding-selection-item="true"]').forEach((item) => observer?.observe(item));
    element.addEventListener("scroll", sync, { passive: true });
    sync();
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(transitionFrame);
      observer?.disconnect();
      element.removeEventListener("scroll", sync);
    };
  }, [activeKey]);

  return createElement(as, {
    ...attributes,
    className: `ui-sliding-selection ui-sliding-selection-${axis}${className ? ` ${className}` : ""}`,
    ref
  }, children);
});
