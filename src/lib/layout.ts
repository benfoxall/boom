import { isVideo, type SourceMeta } from "../types";
import type { Shape } from "./edit";

export type Size = { width: number; height: number };
export type Tile = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  /** Fill the tile, trimming the picture, rather than showing all of it. */
  cover: boolean;
};
type Item = Pick<SourceMeta, "id" | "kind" | "width" | "height">;

const aspect = (s: Item) => (s.width && s.height ? s.width / s.height : 16 / 9);
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * The size of the finished video. Left to itself, one screen at a time keeps its
 * own shape, and several together share a 16:9 frame.
 */
export function outputSize(sources: SourceMeta[], shape: Shape = "auto"): Size {
  const natural = naturalSize(sources.filter(isVideo));
  if (shape === "auto") return natural;
  const side = even(Math.min(1440, Math.max(1080, Math.min(natural.width, natural.height))));
  return { width: side, height: shape === "square" ? side : even((side * 16) / 9) };
}

function naturalSize(videos: SourceMeta[]): Size {
  const screens = videos.filter((s) => s.kind === "screen");
  const main = screens.length ? screens : videos;
  const together = main.some((a, i) => main.slice(i + 1).some((b) => a.start < b.end && b.start < a.end));
  const size = together ? null : usualSize(main);
  if (size) return { width: even(size.width), height: even(size.height) };
  return screens.length ? { width: 2560, height: 1440 } : { width: 1920, height: 1080 };
}

/** Whichever size was on screen for longest. */
function usualSize(sources: SourceMeta[]): Size | null {
  const totals = new Map<string, { size: Size; time: number }>();
  for (const { start, end, width, height, sizes } of sources) {
    if (!width || !height) continue;
    const all = sizes?.length ? sizes : [{ at: start, width, height }];
    all.forEach((size, i) => {
      const key = `${size.width}x${size.height}`;
      const total = totals.get(key) ?? { size, time: 0 };
      total.time += (all[i + 1]?.at ?? end) - size.at;
      totals.set(key, total);
    });
  }
  return [...totals.values()].sort((a, b) => b.time - a.time)[0]?.size ?? null;
}

/**
 * Where everything goes. Screens fill the frame, sharing it if there are several.
 * Cameras sit as circles in the corner, or take over when no screen is showing.
 */
export function layout(visible: Item[], { width, height }: Size): Tile[] {
  const screens = visible.filter((s) => s.kind === "screen");
  const cameras = visible.filter((s) => s.kind === "camera");
  const unit = Math.min(width, height);

  const main = grid(screens.length ? screens : cameras, width, height, !screens.length);
  if (!screens.length) return main;

  const size = unit * 0.24;
  const gap = unit * 0.03;
  return [
    ...main,
    ...cameras.map((c, i) => ({
      id: c.id,
      x: width - (size + gap) * (i + 1),
      y: height - size - gap,
      width: size,
      height: size,
      radius: size / 2,
      cover: true,
    })),
  ];
}

function grid(items: Item[], width: number, height: number, cover: boolean): Tile[] {
  if (!items.length) return [];
  if (items.length === 1) {
    if (cover) return [{ id: items[0].id, x: 0, y: 0, width, height, radius: 0, cover }];
    const a = aspect(items[0]);
    // Same shape as the frame, give or take rounding: go edge to edge.
    if (Math.abs(a / (width / height) - 1) < 0.01)
      return [{ id: items[0].id, x: 0, y: 0, width, height, radius: 0, cover: true }];
  }

  const unit = Math.min(width, height);
  const gap = unit * 0.03;
  let best: Tile[] = [];
  let bestArea = -1;
  for (let cols = 1; cols <= items.length; cols++) {
    const rows = Math.ceil(items.length / cols);
    const cw = (width - gap * (cols + 1)) / cols;
    const ch = (height - gap * (rows + 1)) / rows;
    const tiles = items.map((item, i) => {
      const row = Math.floor(i / cols);
      const inRow = Math.min(cols, items.length - row * cols);
      const w = cover ? cw : Math.min(cw, ch * aspect(item));
      const h = cover ? ch : w / aspect(item);
      const rowLeft = (width - inRow * cw - (inRow - 1) * gap) / 2;
      return {
        id: item.id,
        x: rowLeft + (i % cols) * (cw + gap) + (cw - w) / 2,
        y: gap + row * (ch + gap) + (ch - h) / 2,
        width: w,
        height: h,
        radius: unit * 0.012,
        cover,
      };
    });
    const area = Math.min(...tiles.map((t) => t.width * t.height));
    if (area > bestArea) [best, bestArea] = [tiles, area];
  }
  return best;
}
