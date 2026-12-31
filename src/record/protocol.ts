import type { Kind, Session } from "../types";

export type ToWorker =
  | { type: "add"; id: string; kind: Kind; readable: ReadableStream<VideoFrame | AudioData> }
  | { type: "remove"; id: string }
  | { type: "start"; id: string; name: string; sources: { id: string; kind: Kind; name: string }[] }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" };

export type FromWorker =
  | { type: "started" }
  | { type: "paused" }
  | { type: "resumed" }
  | { type: "stopped"; session: Session }
  /** Several times a second: session time, and how loud each audio source is (0-1). */
  | { type: "tick"; time: number; levels: Record<string, number> }
  /** A source stopped being written, on its own or because of an error. */
  | { type: "sourceFailed"; id: string; message: string }
  /** Nothing worth carrying on for. */
  | { type: "allEnded" }
  | { type: "failed"; message: string };
