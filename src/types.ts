export type Kind = "screen" | "camera" | "audio";

/** One recorded track. Each lives in its own file, all sharing the session's clock. */
export type SourceMeta = {
  id: string;
  kind: Kind;
  name: string;
  file: string;
  width?: number;
  height?: number;
  /** Session time (seconds) at which this source stopped producing. */
  end: number;
  /** Loudness, 0-100, PEAKS_PER_SECOND entries per second. Audio only. */
  peaks?: number[];
};

export type Session = {
  id: string;
  name: string;
  createdAt: number;
  status: "recording" | "saved";
  duration: number;
  sources: SourceMeta[];
  /** Set when the tab went away mid-recording and we rebuilt this from disk. */
  recovered?: boolean;
};

export const PEAKS_PER_SECOND = 20;

export const isVideo = (s: { kind: Kind }) => s.kind !== "audio";
