import { expect, test } from "vitest";
import { Clock } from "../src/lib/clock";

test("stands still while paused", () => {
  let now = 100;
  const clock = new Clock(() => now);
  now = 105;
  expect(clock.time).toBe(0);
  clock.run();
  now = 108;
  expect(clock.time).toBe(3);
  clock.pause();
  clock.pause();
  now = 200;
  expect(clock.time).toBe(3);
  clock.run();
  clock.run();
  now = 201;
  expect(clock.time).toBe(4);
});
