import { expect, test } from "vitest";
import type { SourceMeta } from "../src/types";
import { layout, outputSize } from "../src/lib/layout";

const screen = (id: string, width = 1600, height = 1000, start = 0, end = 10): SourceMeta => ({
  id,
  kind: "screen",
  name: id,
  file: "",
  width,
  height,
  start,
  end,
});
const camera: SourceMeta = { ...screen("cam", 1280, 720), kind: "camera" };

test("a single screen keeps its shape and fills the frame", () => {
  const size = outputSize([screen("a", 1601, 999), camera]);
  expect(size).toEqual({ width: 1602, height: 1000 });
  expect(layout([screen("a", 1601, 999)], size)[0]).toMatchObject({ x: 0, y: 0, ...size });
});

test("the camera sits in the corner, or fills the frame alone", () => {
  const size = outputSize([screen("a"), camera]);
  const [, small] = layout([screen("a"), camera], size);
  expect(small.width).toBe(small.height);
  expect(small.x).toBeGreaterThan(size.width / 2);
  expect(layout([camera], size)).toMatchObject([{ ...size, cover: true }]);
});

test("several screens share the frame without overlapping", () => {
  const screens = ["a", "b", "c", "d", "e"].map((id) => screen(id));
  for (let n = 2; n <= 5; n++) {
    const size = outputSize(screens);
    const tiles = layout(screens.slice(0, n), size);
    for (const t of tiles) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.x + t.width).toBeLessThanOrEqual(size.width);
      expect(t.y + t.height).toBeLessThanOrEqual(size.height);
      expect(t.width / t.height).toBeCloseTo(1.6);
      for (const o of tiles)
        if (o !== t)
          expect(
            t.x >= o.x + o.width || o.x >= t.x + t.width || t.y >= o.y + o.height || o.y >= t.y + t.height,
          ).toBe(true);
    }
  }
});

test("nothing visible is fine", () => expect(layout([], { width: 100, height: 100 })).toEqual([]));

test("one screen after another is still one at a time", () => {
  expect(outputSize([screen("a", 800, 600, 0, 4), screen("b", 1000, 500, 4, 10)])).toEqual({ width: 1000, height: 500 });
  expect(outputSize([screen("a", 800, 600, 0, 5), screen("b", 1000, 500, 4, 10)])).toEqual({ width: 2560, height: 1440 });
});

test("a resized window goes by the size it had for longest", () => {
  const sizes = [
    { at: 0, width: 800, height: 600 },
    { at: 3, width: 700, height: 900 },
    { at: 9, width: 800, height: 600 },
  ];
  expect(outputSize([{ ...screen("a", 1200, 900), sizes }])).toEqual({ width: 700, height: 900 });
});

test("square and portrait", () => {
  expect(outputSize([screen("a", 1600, 1200)], "square")).toEqual({ width: 1200, height: 1200 });
  expect(outputSize([screen("a", 640, 480)], "portrait")).toEqual({ width: 1080, height: 1920 });
});
