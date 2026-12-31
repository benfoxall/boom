/**
 * Records every source, each to its own file, against one shared clock.
 *
 * Frames are stamped with the session clock as they arrive, so sources stay in
 * step however they were captured, and pausing is just the clock standing still.
 * It all happens in a worker so a busy or hidden page can't disturb it.
 */
import {
  AudioSample,
  AudioSampleSource,
  getFirstEncodableVideoCodec,
  MkvOutputFormat,
  Output,
  Quality,
  StreamTarget,
  VideoSample,
  VideoSampleSource,
} from "mediabunny";
import { Clock } from "../lib/clock";
import { lockName, openForWriting, saveSession, sessionDir } from "../store";
import { type Kind, PEAKS_PER_SECOND, type Session, type SourceMeta } from "../types";
import type { FromWorker, ToWorker } from "./protocol";

const MAX_SIDE = 2560;
/** Room for a window to grow into. Beyond this it still fits, just less sharply. */
const HEADROOM = 1.5;
const SAMPLE_RATE = 48000;
/** Rewrite a still picture this often, so that a quiet window still reaches the disk. */
const HEARTBEAT = 0.5;

const post = (message: FromWorker) => postMessage(message);
const say = (e: unknown) => (e instanceof Error ? e.message : String(e));

const taps = new Map<string, Tap>();
let take: Take | null = null;

/** A live source. Always being read, whether or not we're recording. */
abstract class Tap<T extends VideoFrame | AudioData = any> {
  private reader: ReadableStreamDefaultReader<T>;
  ended = false;
  private removed = false;

  constructor(
    readonly id: string,
    readonly kind: Kind,
    readonly name: string,
    /** What sort of screen: "monitor", "window" or "browser". */
    readonly surface: string | undefined,
    readable: ReadableStream<T>,
  ) {
    this.reader = readable.getReader();
    this.pump();
  }

  private async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.receive(value);
      }
    } catch (e) {
      console.warn("Source stopped", e);
    }
    this.ended = true;
    if (!this.removed) take?.sourceEnded(this.id);
    this.release();
  }

  abstract receive(data: T): void;
  release() {}
  close() {
    this.removed = true;
    this.reader.cancel().catch(() => {});
  }
}

class VideoTap extends Tap<VideoFrame> {
  /** The latest frame: what the source looks like right now. */
  frame: VideoFrame | null = null;

  receive(frame: VideoFrame) {
    this.frame?.close();
    this.frame = frame;
    take?.video(this.id)?.write(frame);
  }
  release() {
    this.frame?.close();
    this.frame = null;
  }
}

class AudioTap extends Tap<AudioData> {
  level = 0;

  receive(data: AudioData) {
    const peak = loudness(data);
    this.level = Math.max(this.level, peak);
    take?.audio(this.id)?.write(data, peak);
    data.close();
  }
}

function loudness(data: AudioData) {
  const samples = new Float32Array(data.numberOfFrames);
  data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  return Math.min(1, peak);
}

/** One source being written to one file. */
abstract class Lane {
  protected output: Output | null = null;
  private file: Awaited<ReturnType<typeof openForWriting>> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  protected pending = 0;
  private finishing: Promise<void> | null = null;
  closed = false;

  get bytes() {
    return this.file?.bytes ?? 0;
  }

  constructor(
    readonly meta: SourceMeta,
    protected take: Take,
  ) {}

  /** Work happens strictly in order. The first error closes this lane, and only this one. */
  protected enqueue(work: () => Promise<unknown>) {
    this.pending++;
    this.queue = this.queue
      .then(work)
      .catch((e) => {
        if (this.closed) return;
        this.closed = true;
        this.meta.end = Math.min(this.meta.end, this.take.clock.time);
        console.error(e);
        post({ type: "sourceFailed", id: this.meta.id, message: say(e) });
        this.take.checkEnded(this.meta.kind);
      })
      .finally(() => this.pending--);
  }

  protected async open(addTrack: (output: Output) => void) {
    this.file = await openForWriting(this.take.dir, this.meta.file);
    this.output = new Output({ format: new MkvOutputFormat(), target: new StreamTarget(this.file.writable) });
    addTrack(this.output);
    await this.output.start();
  }

  finish(at: number): Promise<void> {
    return (this.finishing ??= (async () => {
      if (!this.closed) {
        this.meta.end = at;
        this.lastWords(at);
      }
      this.closed = true;
      await this.queue;
      try {
        if (this.output) await this.output.finalize();
      } catch (e) {
        console.error("Couldn't finish", this.meta.file, e);
      } finally {
        this.file?.close();
      }
    })());
  }

  protected lastWords(_at: number) {}
}

class VideoLane extends Lane {
  private source: VideoSampleSource | null = null;
  private last = -1;
  private canvas: OffscreenCanvas | null = null;

  /** Queues a copy of the frame, stamped now (or `at`). */
  write(frame: VideoFrame | null, at?: number) {
    if (!frame || this.closed || (at === undefined && !this.take.clock.running)) return;
    // The encoder can't keep up: skip this one. Never skip a frame someone asked for.
    if (at === undefined && this.pending > 3) return;
    const timestamp = Math.max(at ?? this.take.clock.time, this.last + 0.001);
    if (this.last < 0) this.meta.start = timestamp;
    this.last = timestamp;
    const copy = frame.clone();
    this.enqueue(async () => {
      let sample: VideoSample | null = null;
      try {
        this.source ??= await this.prepare(copy);
        sample = new VideoSample(this.fit(copy, timestamp), { timestamp });
        await this.source.add(sample);
      } finally {
        sample?.close();
        copy.close();
      }
    });
  }

  heartbeat(frame: VideoFrame | null) {
    if (this.take.clock.time - this.last >= HEARTBEAT) this.write(frame);
  }

  frame() {
    return (taps.get(this.meta.id) as VideoTap | undefined)?.frame ?? null;
  }

  protected lastWords(at: number) {
    this.write(this.frame(), at);
  }

  /**
   * A file's video can't change size but a window can. So the picture goes in the
   * top left, at full size if there's room, with a note of how much of the file it fills.
   */
  private fit(frame: VideoFrame, at: number) {
    const [fileWidth, fileHeight] = [this.meta.width!, this.meta.height!];
    const scale = Math.min(1, fileWidth / frame.displayWidth, fileHeight / frame.displayHeight);
    const width = Math.max(2, Math.round(frame.displayWidth * scale));
    const height = Math.max(2, Math.round(frame.displayHeight * scale));
    const canvas = (this.canvas ??= new OffscreenCanvas(fileWidth, fileHeight));
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const sizes = (this.meta.sizes ??= []);
    const now = sizes.at(-1);
    if (now?.width !== width || now.height !== height) {
      sizes.push({ at, width, height });
      this.take.unsaved = true;
      ctx.clearRect(0, 0, fileWidth, fileHeight);
    }
    ctx.drawImage(frame, 0, 0, width, height);
    return canvas;
  }

  private async prepare({ displayWidth, displayHeight }: VideoFrame) {
    const resizable = ["window", "browser"].includes(taps.get(this.meta.id)?.surface ?? "");
    const scale = Math.min(1, MAX_SIDE / Math.max(displayWidth, displayHeight));
    const side = (n: number) => {
      const fitted = Math.ceil((n * scale) / 2) * 2;
      return Math.max(2, resizable ? Math.max(fitted, Math.min(MAX_SIDE, Math.ceil((n * HEADROOM) / 2) * 2)) : fitted);
    };
    const [width, height] = [side(displayWidth), side(displayHeight)];
    const quality = new Quality({ quality: "high", preferBitrate: true });
    const codec = await getFirstEncodableVideoCodec(["avc", "vp9", "vp8"], { width, height, quality });
    if (!codec) throw new Error("This browser can't encode video");
    const source = new VideoSampleSource({
      codec,
      quality,
      keyFrameInterval: 1, // quick seeking in the editor
      latencyMode: "realtime",
    });
    await this.open((output) => output.addVideoTrack(source));
    this.meta.width = width;
    this.meta.height = height;
    this.take.save();
    return source;
  }
}

class AudioLane extends Lane {
  private source: AudioSampleSource | null = null;
  /** Session time up to which audio has been written. */
  private head = this.meta.start;

  /**
   * Audio is laid end to end rather than by arrival time, which jitters. If the
   * device falls behind the clock (it was muted, or drifted), silence fills the gap.
   */
  write(data: AudioData, peak: number) {
    if (this.closed || !this.take.clock.running) return;
    const duration = data.numberOfFrames / data.sampleRate;
    const heard = Math.max(0, this.take.clock.time - duration);
    if (heard - this.head < -0.25) return; // running ahead: drop some
    if (heard - this.head > 0.08) this.silence(heard - this.head, data.sampleRate, data.numberOfChannels);

    const sample = new AudioSample(data.clone());
    sample.setTimestamp(this.head);
    this.add(sample);

    const peaks = (this.meta.peaks ??= []);
    const bin = Math.floor(this.head * PEAKS_PER_SECOND);
    while (peaks.length <= bin) peaks.push(0);
    peaks[bin] = Math.max(peaks[bin], Math.round(peak * 100));
    this.head += duration;
  }

  private silence(seconds: number, sampleRate: number, numberOfChannels: number) {
    let frames = Math.round(seconds * sampleRate);
    while (frames > 0) {
      const n = Math.min(frames, sampleRate);
      this.add(
        new AudioSample({
          data: new Float32Array(n * numberOfChannels),
          format: "f32",
          numberOfChannels,
          sampleRate,
          timestamp: this.head,
        }),
      );
      this.head += n / sampleRate;
      frames -= n;
    }
  }

  private add(sample: AudioSample) {
    this.enqueue(async () => {
      try {
        if (!this.source) {
          const source = new AudioSampleSource({
            codec: "opus",
            quality: new Quality("high"),
            transform: { sampleRate: SAMPLE_RATE, numberOfChannels: 2 },
          });
          await this.open((output) => output.addAudioTrack(source));
          this.source = source;
        }
        await this.source.add(sample);
      } finally {
        sample.close();
      }
    });
  }
}

/** One recording, from Record to Stop. */
class Take {
  readonly clock = new Clock();
  /** Something about the session has changed since it was last saved. */
  unsaved = false;
  private lanes: Lane[] = [];
  private saving: Promise<unknown> = Promise.resolve();
  private toldEnded = false;
  private unlock = () => {};

  private constructor(
    readonly session: Session,
    readonly dir: FileSystemDirectoryHandle,
  ) {}

  /** Starts recording a source, from this moment on. */
  attach(tap: Tap) {
    const { id, kind, name } = tap;
    const meta: SourceMeta = { id, kind, name, file: `${id}.mkv`, start: this.clock.time, end: Infinity };
    this.session.sources.push(meta);
    this.lanes.push(kind === "audio" ? new AudioLane(meta, this) : new VideoLane(meta, this));
    if (tap instanceof VideoTap) this.video(id)?.write(tap.frame);
    this.unsaved = true;
  }

  detach(id: string) {
    this.lane(id)?.finish(this.clock.time);
    this.unsaved = true;
  }

  get bytes() {
    return this.lanes.reduce((sum, l) => sum + l.bytes, 0);
  }

  static async start(m: Extract<ToWorker, { type: "start" }>) {
    const session: Session = {
      id: m.id,
      name: m.name,
      createdAt: Date.now(),
      status: "recording",
      duration: 0,
      sources: [],
    };
    const t = new Take(session, await sessionDir(m.id, true));
    await new Promise<void>((locked) =>
      navigator.locks.request(lockName(m.id), () => {
        locked();
        return new Promise<void>((release) => (t.unlock = release));
      }),
    );
    for (const id of m.sources) {
      const tap = taps.get(id);
      if (tap) t.attach(tap);
    }
    await t.save();
    t.run();
    return t;
  }

  private lane(id: string) {
    return this.lanes.find((l) => l.meta.id === id);
  }
  video = (id: string) => this.lane(id) as VideoLane | undefined;
  audio = (id: string) => this.lane(id) as AudioLane | undefined;
  private videos = () => this.lanes.filter((l) => l instanceof VideoLane);

  /** Starts the clock, writing what every source looks like at this moment. */
  run() {
    const at = this.clock.time;
    this.clock.run();
    for (const lane of this.videos()) lane.write(lane.frame(), at);
  }

  pause() {
    this.clock.pause();
  }

  heartbeat() {
    if (this.unsaved && !this.busySaving) this.save().catch((e) => console.warn("Couldn't save", e));
    if (this.clock.running) for (const lane of this.videos()) lane.heartbeat(lane.frame());
  }

  sourceEnded(id: string) {
    const lane = this.lane(id);
    if (!lane) return;
    lane.finish(this.clock.time);
    this.checkEnded(lane.meta.kind);
  }

  /** Done when the last screen goes, or the last of anything. While paused, there's time to add another. */
  checkEnded(kind: Kind) {
    const open = this.lanes.filter((l) => !l.closed);
    const carryOn = kind === "screen" ? open.some((l) => l.meta.kind === "screen") : open.length > 0;
    if (carryOn || !this.clock.running || this.toldEnded) return;
    this.toldEnded = true;
    post({ type: "allEnded" });
  }

  private busySaving = false;
  save() {
    const json = structuredClone(this.session);
    this.unsaved = false;
    this.busySaving = true;
    const saving = this.saving
      .catch(() => {})
      .then(() => saveSession(json))
      .finally(() => (this.busySaving = this.saving !== saving));
    return (this.saving = saving);
  }

  async stop(): Promise<Session> {
    this.clock.pause();
    const duration = this.clock.time;
    await Promise.all(this.lanes.map((l) => l.finish(duration)));

    const { session } = this;
    session.duration = duration;
    session.status = "saved";
    // Screens are asked for their sound, but often make none. Don't keep a row of nothing.
    // Nor of something added and removed again while paused.
    const caught = (s: SourceMeta) =>
      Math.min(s.end, duration) - s.start > 0.05 && (s.kind === "audio" ? s.peaks?.some((p) => p > 0) : s.width);
    for (const s of session.sources) if (!caught(s)) await this.dir.removeEntry(s.file).catch(() => {});
    session.sources = session.sources
      .filter(caught)
      .map((s) => ({ ...s, end: Math.min(s.end, duration) }));
    try {
      await this.save();
    } finally {
      this.unlock();
    }
    return session;
  }
}

setInterval(() => {
  take?.heartbeat();
  const levels: Record<string, number> = {};
  for (const tap of taps.values()) {
    if (!(tap instanceof AudioTap)) continue;
    levels[tap.id] = tap.level;
    tap.level = 0;
  }
  post({ type: "tick", time: take?.clock.time ?? 0, bytes: take?.bytes ?? 0, levels });
}, 100);

async function handle(m: ToWorker) {
  switch (m.type) {
    case "add": {
      const tap = new (m.kind === "audio" ? AudioTap : VideoTap)(m.id, m.kind, m.name, m.surface, m.readable as any);
      taps.set(m.id, tap);
      take?.attach(tap);
      break;
    }
    case "remove":
      take?.detach(m.id);
      taps.get(m.id)?.close();
      taps.delete(m.id);
      break;
    case "start":
      take = await Take.start(m);
      post({ type: "started" });
      // Anything that ended while we were getting going.
      for (const id of m.sources) if (taps.get(id)?.ended !== false) take.sourceEnded(id);
      break;
    case "pause":
      take?.pause();
      post({ type: "paused" });
      break;
    case "resume":
      take?.run();
      post({ type: "resumed" });
      break;
    case "stop": {
      if (!take) break;
      const session = await take.stop();
      take = null;
      post({ type: "stopped", session });
      break;
    }
  }
}

// One message at a time: a stop sent straight after a start waits for it.
let queue = Promise.resolve();
onmessage = ({ data }: MessageEvent<ToWorker>) => {
  queue = queue.then(() => handle(data)).catch((e) => {
    console.error(e);
    post({ type: "failed", message: say(e) });
  });
};
