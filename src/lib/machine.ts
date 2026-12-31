/**
 * The recording state machine.
 *
 * Every button press and every acknowledgement from the recording worker is an
 * event. Anything not listed for the current state is ignored, so late or
 * repeated events (a double click, a "paused" that lands after "stop") are harmless.
 */
export type State =
  | "idle" // no sources
  | "ready" // sources connected, nothing recording
  | "starting"
  | "recording"
  | "pausing"
  | "paused"
  | "resuming"
  | "stopping"
  | "failed";

export type Event =
  | "HAS_SOURCES"
  | "NO_SOURCES"
  | "RECORD"
  | "STARTED"
  | "PAUSE"
  | "PAUSED"
  | "RESUME"
  | "RESUMED"
  | "STOP"
  | "STOPPED"
  | "FAIL"
  | "RESET";

const transitions: Record<State, Partial<Record<Event, State>>> = {
  idle: { HAS_SOURCES: "ready", FAIL: "failed" },
  ready: { NO_SOURCES: "idle", RECORD: "starting", FAIL: "failed" },
  starting: { STARTED: "recording", STOP: "stopping", FAIL: "failed" },
  recording: { PAUSE: "pausing", STOP: "stopping", FAIL: "failed" },
  pausing: { PAUSED: "paused", STOP: "stopping", FAIL: "failed" },
  paused: { RESUME: "resuming", STOP: "stopping", FAIL: "failed" },
  resuming: { RESUMED: "recording", STOP: "stopping", FAIL: "failed" },
  stopping: { STOPPED: "idle", FAIL: "failed" },
  failed: { RESET: "idle" },
};

export const next = (state: State, event: Event): State | null => transitions[state][event] ?? null;

/** Is there anything on its way to disk? */
export const isActive = (s: State) => !["idle", "ready", "failed"].includes(s);

export class Machine {
  state: State = "idle";
  constructor(private onChange: (state: State, event: Event) => void) {}

  can(event: Event) {
    return next(this.state, event) !== null;
  }

  /** Returns whether the event was accepted. */
  send(event: Event): boolean {
    const to = next(this.state, event);
    if (!to) return false;
    this.state = to;
    this.onChange(to, event);
    return true;
  }
}
