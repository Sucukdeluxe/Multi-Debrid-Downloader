import { memo, useEffect, useLayoutEffect, useMemo, useRef, type ReactElement, type ReactNode } from "react";
import appIconUrl from "../../../assets/app_icon.png";
import { Icon } from "../ui/Icon";
import { buildMainNavigation, type MainView } from "./shell-model";

export interface AppHeaderProps {
  activeView: MainView;
  onViewChange: (view: MainView) => void;
  actions: ReactNode;
}

const useHeaderLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export const AppHeader = memo(function AppHeader({ activeView, onViewChange, actions }: AppHeaderProps): ReactElement {
  const navigation = useMemo(() => buildMainNavigation(activeView), [activeView]);
  const navigationRef = useRef<HTMLElement>(null);

  useHeaderLayoutEffect(() => {
    const element = navigationRef.current;
    if (!element) return;
    let frame = 0;
    let lastX = Number.NaN;
    let lastY = Number.NaN;
    let lastW = Number.NaN;
    let lastH = Number.NaN;
    const sync = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const activeItem = element.querySelector<HTMLElement>(`.md-shell-navigation-item[data-main-view="${activeView}"]`);
        if (!activeItem) return;
        const navigationRect = element.getBoundingClientRect();
        const itemRect = activeItem.getBoundingClientRect();
        const nextX = itemRect.left - navigationRect.left;
        const nextY = itemRect.top - navigationRect.top;
        const nextW = itemRect.width;
        const nextH = itemRect.height;
        if (nextX !== lastX || nextY !== lastY || nextW !== lastW || nextH !== lastH) {
          lastX = nextX;
          lastY = nextY;
          lastW = nextW;
          lastH = nextH;
          element.style.setProperty("--md-navigation-active-x", `${nextX}px`);
          element.style.setProperty("--md-navigation-active-y", `${nextY}px`);
          element.style.setProperty("--md-navigation-active-width", `${nextW}px`);
          element.style.setProperty("--md-navigation-active-height", `${nextH}px`);
        }
        element.classList.add("has-active-indicator");
      });
    };
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    element.querySelectorAll<HTMLElement>(".md-shell-navigation-item").forEach((item) => observer.observe(item));
    sync();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [activeView]);

  return (
    <header className="md-shell-header" data-ui-region="header">
      <div className="md-shell-brand"><img alt="" className="md-shell-brand-mark" src={appIconUrl} /><span>Multi-Debrid Downloader</span></div>
      <nav aria-label="Hauptnavigation" className="md-shell-navigation" ref={navigationRef} role="tablist">
        {navigation.map((item) => (
          <button
            aria-current={item.active ? "page" : undefined}
            aria-selected={item.active}
            className={`md-shell-navigation-item${item.active ? " is-active" : ""}`}
            data-main-view={item.id}
            data-visual-active-view={item.active ? item.id : undefined}
            key={item.id}
            onClick={() => onViewChange(item.id)}
            role="tab"
            tabIndex={-1}
            title={item.label}
            type="button"
          >
            <Icon name={item.icon} size={18} />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
      {actions ? <div aria-label="Globale Aktionen" className="md-shell-header-actions" role="group">{actions}</div> : null}
    </header>
  );
});
