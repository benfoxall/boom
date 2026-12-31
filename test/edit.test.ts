import { expect, test } from "vitest";
import * as E from "../src/lib/edit";
import type { Session } from "../src/types";

const session = { duration: 10, sources: [{ id: "a" }, { id: "b" }, { id: "mic" }] } as Session;
const start = E.initialEdit(session);
const times = (e: E.Edit) => e.sections.map((s) => [s.start, s.end]);

test("splits, and ignores splits too near an edge", () => {
  const e = E.split(start, 4);
  expect(times(e)).toEqual([[0, 4], [4, 10]]);
  expect(E.split(e, 4)).toBe(e);
  expect(E.split(e, 4.05)).toBe(e);
  expect(E.split(e, 10)).toBe(e);
});

test("boundaries can't cross their neighbours", () => {
  const e = E.split(E.split(start, 4), 6);
  expect(times(E.moveBoundary(e, 1, 5))).toEqual([[0, 5], [5, 6], [6, 10]]);
  expect(E.moveBoundary(e, 1, 9).sections[1].start).toBeCloseTo(5.9);
  expect(E.moveBoundary(e, 2, 0).sections[2].start).toBeCloseTo(4.1);
});

test("joining keeps the earlier section's settings", () => {
  const e = E.patch(E.split(start, 4), 0, { speed: 4 });
  expect(E.join(e, 1).sections).toEqual([{ ...start.sections[0], speed: 4 }]);
  expect(E.join(e, 0)).toBe(e);
});

test("cuts and speeds shape the output", () => {
  let e = E.split(E.split(start, 4), 6);
  e = E.patch(e, 1, { cut: true });
  e = E.patch(e, 2, { speed: 2 });
  expect(E.outputDuration(e)).toBe(6);
  expect(E.placed(e).map((s) => [s.outStart, s.outEnd])).toEqual([[0, 4], [4, 6]]);
  expect(E.outputDuration(E.patch(start, 0, { cut: true }))).toBe(0);
});

test("solo leaves sound alone, and undoes itself", () => {
  const e = E.solo(start, 0, "a", ["a", "b"]);
  expect(e.sections[0].on).toEqual(["mic", "a"]);
  expect(E.solo(e, 0, "a", ["a", "b"]).sections[0].on).toEqual(["mic", "a", "b"]);
});

test("spots saved edits that don't fit", () => {
  expect(E.isValidEdit(E.split(start, 3), session)).toBe(true);
  expect(E.isValidEdit(null, session)).toBe(false);
  expect(E.isValidEdit(start, { ...session, duration: 11 })).toBe(false);
});

test("changing sections keeps the look", () => {
  let e: E.Edit = { ...start, background: "black", shape: "square" };
  e = E.moveBoundary(E.split(e, 4), 1, 5);
  e = E.join(E.toggleSource(e, 0, "a"), 1);
  expect(e).toMatchObject({ background: "black", shape: "square" });
});

test("cycles through options", () => {
  expect(E.after(E.SHAPES, "auto")).toBe("square");
  expect(E.after(E.SHAPES, "portrait")).toBe("auto");
});
