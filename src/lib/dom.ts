type Child = Node | string | null | undefined | false;
type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], "style" | "dataset">> & {
  style?: string;
  data?: Record<string, string>;
  aria?: Record<string, string>;
};

/** Makes an element. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<K> = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  const { style, data, aria, ...rest } = props;
  Object.assign(el, rest);
  if (style) el.style.cssText = style;
  Object.assign(el.dataset, data);
  for (const [k, v] of Object.entries(aria ?? {})) el.setAttribute(`aria-${k}`, v);
  el.append(...children.filter((c): c is Node | string => c instanceof Node || !!c));
  return el;
}

/** 0:07, 12:34, 1:02:03. With `fine`, tenths too. */
export function time(seconds: number, fine = false) {
  const tenths = fine ? Math.floor(seconds * 10 + 1e-6) : Math.floor(seconds + 1e-6) * 10;
  const s = Math.floor(tenths / 10);
  const [hh, mm, ss] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  const clock = hh ? `${hh}:${String(mm).padStart(2, "0")}` : `${mm}`;
  return `${clock}:${String(ss).padStart(2, "0")}${fine ? `.${tenths % 10}` : ""}`;
}

/** A button that asks "Sure?" before doing something permanent. */
export function sureButton(label: string, className: string, action: () => void) {
  const b = h("button", { className, textContent: label });
  let timer = 0;
  b.onclick = () => {
    if (timer) {
      clearTimeout(timer);
      return action();
    }
    b.textContent = "Sure?";
    timer = window.setTimeout(() => {
      timer = 0;
      b.textContent = label;
    }, 3000);
  };
  return b;
}
