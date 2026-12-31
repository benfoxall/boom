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
import { layout, type Size, type Tile } from "../lib/layout";
import { readFile } from "../store";
import type { Session, SourceMeta } from "../types";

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

/** The videos on screen at time t: switched on, and not already over. */
export const visibleAt = (media: Media, on: string[], t: number) =>
  media.video.filter((v) => on.includes(v.meta.id) && t <= v.meta.end);

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Draws one finished frame. The preview and the render both come through here. */
export function compose(ctx: Context, size: Size, visible: SourceMeta[], picture: (id: string) => VideoSample | null) {
  ctx.fillStyle = "#00ffbb";
  ctx.fillRect(0, 0, size.width, size.height);
  for (const tile of layout(visible, size)) {
    const sample = picture(tile.id);
    if (sample) place(ctx, sample, tile);
  }
}

function place(ctx: Context, sample: VideoSample, { x, y, width, height, radius, cover }: Tile) {
  let [sw, sh] = [sample.displayWidth, sample.displayHeight];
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
