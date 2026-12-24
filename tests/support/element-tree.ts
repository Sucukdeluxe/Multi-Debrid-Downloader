import { cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type Render = (props: unknown, ref: unknown) => ReactNode;

function resolveRender(type: unknown): Render | null {
  if (typeof type === "function") return type as Render;
  if (typeof type !== "object" || type === null) return null;
  const wrapper = type as { $$typeof?: symbol; type?: unknown; render?: Render };
  if (wrapper.$$typeof === Symbol.for("react.memo")) return resolveRender(wrapper.type);
  if (wrapper.$$typeof === Symbol.for("react.forward_ref")) return wrapper.render ?? null;
  return null;
}

function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand);
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<{ children?: ReactNode }>;
  const render = resolveRender(element.type);
  if (render) return expand(render(element.props, (element as { ref?: unknown }).ref ?? null));
  return element.props.children === undefined ? element : cloneElement(element, { children: expand(element.props.children) });
}

export function resolveElementTree(element: ReactElement): ReactElement {
  let resolved: ReactNode = null;
  renderToStaticMarkup(createElement(function ElementTreeProbe() {
    resolved = expand(element);
    return null;
  }));
  return resolved as unknown as ReactElement;
}
