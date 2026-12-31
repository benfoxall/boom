import type { VideoSample } from "mediabunny";
import { backgroundOf, type Edit, indexAt, type Section, shapeOf } from "../lib/edit";
import { outputSize } from "../lib/layout";
import { audioBuffers, compose, type Media, type VideoMedia, visibleAt, visibleBetween } from "./media";

/** Previews an edit: stills while scrubbing, and playback that follows its cuts and speeds. */
export class Player {
  time = 0;
  playing = false;
  onChange = () => {};

  private ctx: CanvasRenderingContext2D;
  private audio: AudioContext | null = null;
  /** Aborting this ends the current playback. */
  private run: AbortController | null = null;
  private stillWanted = false;
  private stillBusy = false;

  constructor(
    private media: Media,
    private canvas: HTMLCanvasElement,
    private edit: () => Edit,
  ) {
    this.ctx = canvas.getContext("2d")!;
  }

  get duration() {
    return this.media.session.duration;
  }

  seek(t: number) {
    this.pause();
    this.time = Math.min(Math.max(t, 0), this.duration);
    this.onChange();
    this.refresh();
  }

  /** Redraws the still picture. Asking repeatedly only ever draws the latest. */
  async refresh() {
    this.stillWanted = true;
    if (this.stillBusy) return;
    this.stillBusy = true;
    try {
      while (this.stillWanted && !this.playing) {
        this.stillWanted = false;
        const edit = this.edit();
        const visible = visibleAt(this.media, edit.sections[indexAt(edit, this.time)].on, this.time);
        const samples = new Map<string, VideoSample | null>();
        await Promise.all(visible.map(async (v) => samples.set(v.meta.id, await v.sink.getSample(this.time))));
        if (!this.playing) this.draw(visible, (id) => samples.get(id));
        samples.forEach((s) => s?.close());
      }
    } catch (e) {
      if (!this.closed) console.error("Couldn't draw", e);
    } finally {
      this.stillBusy = false;
    }
  }

  private draw(visible: VideoMedia[], picture: Parameters<typeof compose>[2]) {
    const edit = this.edit();
    const size = outputSize(this.media.session.sources, shapeOf(edit));
    // Setting these clears the canvas, so only when they change.
    if (this.canvas.width !== size.width) this.canvas.width = size.width;
    if (this.canvas.height !== size.height) this.canvas.height = size.height;
    compose(this.ctx, { size, background: backgroundOf(edit), visible, time: this.time }, picture);
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.run?.abort();
    this.onChange();
    this.refresh();
  }

  async play() {
    if (this.playing) return;
    const { sections } = this.edit();
    const from = (t: number) => sections.filter((s) => !s.cut && s.end > t + 0.02);
    let queue = from(this.time);
    if (!queue.length) {
      this.time = 0;
      queue = from(0);
    }
    if (!queue.length) return;

    this.playing = true;
    const run = (this.run = new AbortController());
    this.onChange();
    try {
      this.audio ??= new AudioContext();
      await this.audio.resume();
      for (const section of queue) {
        if (run.signal.aborted) return;
        this.time = Math.max(this.time, section.start);
        await this.playSection(section, this.audio, run.signal);
      }
    } catch (e) {
      if (!run.signal.aborted) console.error("Playback stopped", e);
    } finally {
      if (this.run === run) this.pause();
    }
  }

  private async playSection(section: Section, audio: AudioContext, signal: AbortSignal) {
    const start = this.time;
    const { end, speed, on } = section;
    const reels = visibleBetween(this.media, on, start, end).map((v) => new Reel(v.meta.id, v.sink.samples(start, end)));
    const nodes = new Set<AudioBufferSourceNode>();
    try {
      await Promise.all(reels.map((r) => r.ready));
      if (signal.aborted) return;

      // The audio hardware's clock runs the show.
      let zero = audio.currentTime + 0.03;
      const now = () => start + Math.max(0, audio.currentTime - zero) * speed;

      // Fast forward is silent.
      if (speed === 1)
        for (const a of this.media.audio)
          if (on.includes(a.meta.id))
            this.playSound(audioBuffers(a).buffers(start, end), audio, nodes, zero - start, end, signal).catch((e) => {
              if (!signal.aborted) console.warn("Sound stopped", e);
            });

      await new Promise<void>((resolve) => {
        const frame = () => {
          if (signal.aborted) return resolve();
          let t = now();
          // Decoding can't keep up with fast forward: hold the clock back rather than skip.
          const behind = speed > 1 ? Math.min(...reels.map((r) => r.advance(t))) : (reels.forEach((r) => r.advance(t)), t);
          if (behind < t - 0.25) {
            zero += (t - behind) / speed;
            t = Math.max(this.time, behind);
          }
          this.time = Math.min(t, end);
          this.draw(visibleAt(this.media, on, this.time), (id) => reels.find((r) => r.id === id)?.current);
          this.onChange();
          if (t >= end) resolve();
          else requestAnimationFrame(frame);
        };
        frame();
      });
    } finally {
      reels.forEach((r) => r.close());
      for (const n of nodes) n.stop();
    }
  }

  private async playSound(
    buffers: ReturnType<ReturnType<typeof audioBuffers>["buffers"]>,
    audio: AudioContext,
    nodes: Set<AudioBufferSourceNode>,
    offset: number,
    end: number,
    signal: AbortSignal,
  ) {
    for await (const { buffer, timestamp } of buffers) {
      if (signal.aborted) break;
      const at = offset + timestamp;
      const late = Math.max(0, audio.currentTime - at);
      if (late < buffer.duration) {
        const node = new AudioBufferSourceNode(audio, { buffer });
        node.connect(audio.destination);
        node.start(at + late, late, Math.max(0, end - timestamp - late));
        nodes.add(node);
        node.onended = () => nodes.delete(node);
      }
      // Stay about a second ahead.
      while (!signal.aborted && at - audio.currentTime > 1) await new Promise((r) => setTimeout(r, 100));
    }
  }

  private closed = false;
  close() {
    this.closed = true;
    this.pause();
    this.audio?.close();
    this.media.close();
  }
}

/** One source's frames during playback, decoded a little ahead of time. */
class Reel {
  current: VideoSample | null = null;
  private ahead: VideoSample[] = [];
  private done = false;
  private closed = false;
  private wake = () => {};
  readonly ready: Promise<void>;

  constructor(
    readonly id: string,
    private samples: AsyncGenerator<VideoSample, void, unknown>,
  ) {
    this.ready = new Promise((resolve) => this.fill(resolve));
  }

  private async fill(ready: () => void) {
    try {
      for await (const sample of this.samples) {
        if (this.closed) {
          sample.close();
          break;
        }
        this.ahead.push(sample);
        ready();
        if (this.ahead.length >= 3) await new Promise<void>((r) => (this.wake = r));
        if (this.closed) break;
      }
    } catch (e) {
      if (!this.closed) console.error("Decoding stopped", e);
    }
    this.done = true;
    ready();
  }

  /** Moves on to the frame for time t. Returns how far we actually got. */
  advance(t: number): number {
    while (this.ahead.length && (this.ahead[0].timestamp <= t || !this.current)) {
      this.current?.close();
      this.current = this.ahead.shift()!;
    }
    this.wake();
    return this.done || this.ahead.length ? t : (this.current?.timestamp ?? t);
  }

  close() {
    this.closed = true;
    this.current?.close();
    this.ahead.forEach((s) => s.close());
    this.wake();
  }
}
