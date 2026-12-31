import {
  type AudioCodec,
  AudioSample,
  AudioSampleSource,
  CanvasSource,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  type VideoSample,
  WebMOutputFormat,
} from "mediabunny";
import { backgroundOf, type Edit, outputDuration, placed, shapeOf } from "../lib/edit";
import { outputSize } from "../lib/layout";
import { openForWriting, sessionDir } from "../store";
import type { Session } from "../types";
import { type AudioMedia, audioSamples, compose, openMedia, visibleAt, visibleBetween } from "./media";

export type RenderRequest = { session: Session; edit: Edit };
export type RenderMessage =
  | { type: "progress"; done: number }
  | { type: "done"; file: string }
  | { type: "failed"; message: string };

const FPS = 30;
const RATE = 48000;
/** Audio is mixed in blocks of this many frames. */
const BLOCK = 4800;
/** Soften the ends of each section, so that cuts don't click. */
const FADE = 240;

const post = (m: RenderMessage) => postMessage(m);

onmessage = async ({ data }: MessageEvent<RenderRequest>) => {
  try {
    post({ type: "done", file: await render(data) });
  } catch (e) {
    console.error(e);
    post({ type: "failed", message: e instanceof Error ? e.message : String(e) });
  }
};

async function render({ session, edit }: RenderRequest): Promise<string> {
  const media = await openMedia(session);
  const sections = placed(edit);
  const duration = outputDuration(edit);
  if (!duration) throw new Error("Everything is cut");

  const size = outputSize(session.sources, shapeOf(edit));
  const background = backgroundOf(edit);
  const quality = new Quality("high");
  const hasSound = sections.some((s) => s.speed === 1 && media.audio.some((a) => s.on.includes(a.meta.id)));

  // MP4 is what everyone can open. WebM is for browsers that can't make H.264.
  const mp4 = (await getFirstEncodableVideoCodec(["avc"], { ...size, quality })) === "avc";
  const videoCodec = mp4 ? "avc" : await getFirstEncodableVideoCodec(["vp9", "vp8"], { ...size, quality });
  const audioCodecs: AudioCodec[] = mp4 ? ["aac", "opus"] : ["opus"];
  const audioCodec = await getFirstEncodableAudioCodec(audioCodecs, { numberOfChannels: 2, sampleRate: RATE, quality });
  if (!videoCodec || !audioCodec) throw new Error("This browser can't encode video");

  const name = mp4 ? "render.mp4" : "render.webm";
  const file = await openForWriting(await sessionDir(session.id), name);
  try {
    const output = new Output({
      format: mp4 ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
      target: new StreamTarget(file.writable, { chunked: true }),
    });
    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const pictures = new CanvasSource(canvas, { codec: videoCodec, quality });
    output.addVideoTrack(pictures, { frameRate: FPS });
    const sound = hasSound ? new AudioSampleSource({ codec: audioCodec, quality }) : null;
    if (sound) output.addAudioTrack(sound);
    await output.start();

    const totalFrames = Math.max(1, Math.round(duration * FPS));
    let frame = 0;
    for (const section of sections) {
      const { start, end, speed, outStart, outEnd } = section;
      const until = section === sections.at(-1) ? totalFrames : Math.min(totalFrames, Math.ceil(outEnd * FPS - 1e-6));
      const times: number[] = [];
      for (let f = frame; f < until; f++) times.push(Math.min(end, start + Math.max(0, f / FPS - outStart) * speed));

      const reels = visibleBetween(media, section.on, start, end).map((v) => ({
        ...v,
        frames: v.sink.samplesAtTimestamps(times),
        sample: null as VideoSample | null,
      }));
      const mixer = new Mixer(
        speed === 1 && sound ? media.audio.filter((a) => section.on.includes(a.meta.id)) : [],
        start,
        end,
        Math.round(outStart * RATE),
        Math.round(outEnd * RATE),
      );

      for (const t of times) {
        await Promise.all(
          reels.map(async (r) => {
            r.sample?.close();
            r.sample = (await r.frames.next()).value ?? null;
          }),
        );
        const visible = visibleAt(media, section.on, t);
        compose(ctx, { size, background, visible, time: t }, (id) => reels.find((r) => r.meta.id === id)?.sample);
        await pictures.add(frame / FPS, 1 / FPS);
        frame++;
        if (sound) await mixer.writeUpTo(Math.round((frame / FPS) * RATE), sound);
        if (frame % 10 === 0) post({ type: "progress", done: frame / totalFrames });
      }
      if (sound) await mixer.writeUpTo(Infinity, sound);

      for (const r of reels) {
        r.sample?.close();
        await r.frames.return();
      }
      await mixer.close();
    }
    await output.finalize();
  } finally {
    file.close();
    media.close();
  }
  return name;
}

/** Mixes a section's audio sources together, a block at a time. */
class Mixer {
  private tapes: Tape[];
  private at: number;

  constructor(
    sources: AudioMedia[],
    private start: number,
    end: number,
    private from: number,
    private to: number,
  ) {
    this.tapes = sources.map((s) => new Tape(s, start, end));
    this.at = from;
  }

  async writeUpTo(target: number, sound: AudioSampleSource) {
    while (this.at < this.to && (this.at + BLOCK <= target || target === Infinity)) {
      const n = Math.min(BLOCK, this.to - this.at);
      const mix = new Float32Array(n * 2);
      const into = this.at - this.from;
      for (const tape of this.tapes) await tape.mixInto(mix, Math.round(this.start * RATE) + into, n);
      for (let i = 0; i < n; i++) {
        const edge = Math.min(into + i, this.to - this.at - i);
        const gain = Math.min(1, edge / FADE);
        for (const c of [i, n + i]) mix[c] = Math.max(-1, Math.min(1, mix[c] * gain));
      }
      const sample = new AudioSample({
        data: mix,
        format: "f32-planar",
        numberOfChannels: 2,
        sampleRate: RATE,
        timestamp: this.at / RATE,
      });
      await sound.add(sample);
      sample.close();
      this.at += n;
    }
  }

  async close() {
    for (const t of this.tapes) await t.close();
  }
}

/** Reads one audio source from start to finish, as 48kHz stereo. */
class Tape {
  private samples: ReturnType<ReturnType<typeof audioSamples>["samples"]>;
  private piece: { left: Float32Array; right: Float32Array; at: number } | null = null;
  private done = false;

  constructor(source: AudioMedia, start: number, end: number) {
    this.samples = audioSamples(source).samples(start, end);
  }

  private async advance() {
    const { value, done } = await this.samples.next();
    if (done || !value) {
      this.done = true;
      this.piece = null;
      return;
    }
    const read = (planeIndex: number) => {
      const data = new Float32Array(value.numberOfFrames);
      value.copyTo(data, { planeIndex, format: "f32-planar" });
      return data;
    };
    const left = read(0);
    this.piece = {
      left,
      right: value.numberOfChannels > 1 ? read(1) : left,
      at: Math.round(value.timestamp * RATE),
    };
    value.close();
  }

  /** Adds frames [from, from + n) to a planar stereo mix. Gaps stay silent. */
  async mixInto(mix: Float32Array, from: number, n: number) {
    while (!this.done) {
      if (!this.piece || this.piece.at + this.piece.left.length <= from) {
        await this.advance();
        continue;
      }
      const { left, right, at } = this.piece;
      const a = Math.max(from, at);
      const b = Math.min(from + n, at + left.length);
      for (let i = a; i < b; i++) {
        mix[i - from] += left[i - at];
        mix[n + i - from] += right[i - at];
      }
      if (at + left.length >= from + n) return;
      await this.advance();
    }
  }

  close() {
    return this.samples.return();
  }
}
