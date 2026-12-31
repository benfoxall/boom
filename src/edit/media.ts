import {
  AudioBufferSink,
  AudioSampleSink,
  BlobSource,
  Input,
  type InputAudioTrack,
  type InputVideoTrack,
  MATROSKA,
  type VideoSample,
  VideoSampleSink,
} from "mediabunny";
import { type Background, BACKGROUNDS } from "../lib/edit";
import { layout, type Size, type Tile } from "../lib/layout";
import { readFile } from "../store";
import { isLive, type Session, sizeAt, type SourceMeta } from "../types";

export type VideoMedia = { meta: SourceMeta; track: InputVideoTrack; sink: VideoSampleSink };
export type AudioMedia = { meta: SourceMeta; track: InputAudioTrack };
export type Media = { session: Session; video: VideoMedia[]; audio: AudioMedia[]; close(): void };

export async function openMedia(session: Session): Promise<Media> {
  const inputs: Input[] = [];
  const media: Media = { session, video: [], audio: [], close: () => inputs.forEach((i) => i.dispose()) };
  for (const meta of session.sources) {
    const file = await readFile(session.id, meta.file);
    if (!file) continue;
    const input = new Input({ source: new BlobSource(file), formats: [MATROSKA] });
    inputs.push(input);
    if (meta.kind === "audio") {
      const track = await input.getPrimaryAudioTrack();
      if (track) media.audio.push({ meta, track });
    } else {
      const track = await input.getPrimaryVideoTrack();
      if (track) media.video.push({ meta, track, sink: new VideoSampleSink(track) });
    }
  }
  return media;
}

export const audioBuffers = (m: AudioMedia) => new AudioBufferSink(m.track);
export const audioSamples = (m: AudioMedia) => new AudioSampleSink(m.track);

/** The videos on screen at time t: switched on, and being recorded then. */
export const visibleAt = (media: Media, on: string[], t: number) =>
  media.video.filter((v) => on.includes(v.meta.id) && isLive(v.meta, t, media.session.duration));

/** The videos that may be on screen at some point between two times. */
export const visibleBetween = (media: Media, on: string[], from: number, to: number) =>
  media.video.filter((v) => on.includes(v.meta.id) && v.meta.start <= to && v.meta.end >= from);

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Frame = { size: Size; background: Background; visible: VideoMedia[]; time: number };

/** Draws one finished frame. The preview and the render both come through here. */
export function compose(
  ctx: Context,
  { size, background, visible, time }: Frame,
  picture: (id: string) => VideoSample | null | undefined,
) {
  ctx.fillStyle = BACKGROUNDS[background];
  ctx.fillRect(0, 0, size.width, size.height);
  const items = visible.map(({ meta }) => ({ ...meta, ...sizeAt(meta, time) }));
  for (const tile of layout(items, size)) {
    const sample = picture(tile.id);
    if (sample) place(ctx, sample, tile, items.find((i) => i.id === tile.id)!);
  }
}

function place(ctx: Context, sample: VideoSample, { x, y, width, height, radius, cover }: Tile, picture: Partial<Size>) {
  // Where the picture stops short of the file's edge, stay clear of what's beyond.
  const reach = (part = Infinity, all: number) => (part < all ? Math.max(1, part - 1) : all);
  let sw = reach(picture.width, sample.displayWidth);
  let sh = reach(picture.height, sample.displayHeight);
  let [sx, sy] = [0, 0];
  if (cover) {
    const scale = Math.max(width / sw, height / sh);
    sx = (sw - width / scale) / 2;
    sy = (sh - height / scale) / 2;
    sw = width / scale;
    sh = height / scale;
  }
  ctx.save();
  if (radius) {
    const ring = cover ? height * 0.03 : 0; // sets a camera apart from the screen behind it
    ctx.beginPath();
    ctx.roundRect(x - ring, y - ring, width + ring * 2, height + ring * 2, radius + ring);
    ctx.fill(); // still the background colour
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, radius);
    ctx.clip();
  }
  sample.draw(ctx, sx, sy, sw, sh, x, y, width, height);
  ctx.restore();
}
