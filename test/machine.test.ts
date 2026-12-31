import { expect, test } from "vitest";
import { type Event, Machine, type State } from "../src/lib/machine";

function play(...events: Event[]) {
  const states: State[] = [];
  const m = new Machine((s) => states.push(s));
  events.forEach((e) => m.send(e));
  return states;
}

test("record, pause, resume, stop", () => {
  expect(
    play("HAS_SOURCES", "RECORD", "STARTED", "PAUSE", "PAUSED", "RESUME", "RESUMED", "STOP", "STOPPED"),
  ).toEqual(["ready", "starting", "recording", "pausing", "paused", "resuming", "recording", "stopping", "idle"]);
});

test("double clicks do nothing", () => {
  expect(play("HAS_SOURCES", "RECORD", "RECORD", "STARTED", "PAUSE", "PAUSE")).toEqual([
    "ready",
    "starting",
    "recording",
    "pausing",
  ]);
});

test("an acknowledgement that arrives after stop can't revive the recording", () => {
  expect(play("HAS_SOURCES", "RECORD", "STARTED", "PAUSE", "STOP", "PAUSED", "RESUMED").at(-1)).toBe("stopping");
});

test("can stop from every active state", () => {
  const to: Event[] = ["HAS_SOURCES", "RECORD", "STARTED", "PAUSE", "PAUSED", "RESUME"];
  for (let n = 2; n <= to.length; n++) expect(play(...to.slice(0, n), "STOP").at(-1)).toBe("stopping");
});

test("sources can't change the state mid-recording", () => {
  expect(play("HAS_SOURCES", "RECORD", "STARTED", "NO_SOURCES").at(-1)).toBe("recording");
});

test("nothing records without sources", () => {
  expect(play("RECORD", "PAUSE", "STOP")).toEqual([]);
});
