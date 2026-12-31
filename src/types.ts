export type Kind = "screen" | "camera" | "audio";

/** One recorded track. Each lives in its own file, all sharing the session's clock. */
export type SourceMeta = {
  id: string;
  kind: Kind;
  name: string;
  file: string;
  /** The size of the video in the file. The picture may only fill part of it: see `sizes`. */
  width?: number;
  height?: number;
  /** The picture's size from each time on, as windows get resized. It's at the file's top left. */
  sizes?: { at: number; width: number; height: number }[];
  /** Session time (seconds) at which this source was added. */
  start: number;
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

/** Was this source around at time t? When one takes over from another, there's never a moment with both. */
export const isLive = (s: SourceMeta, t: number, duration: number) =>
  t >= s.start && (t < s.end || s.end >= duration);

/** The size of the picture at time t. */
export function sizeAt(s: SourceMeta, t: number) {
  const size = s.sizes?.findLast((z) => z.at <= t) ?? s.sizes?.[0] ?? s;
  return { width: size.width, height: size.height };
}

export const isVideo = (s: { kind: Kind }) => s.kind !== "audio";
