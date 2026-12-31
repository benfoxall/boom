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

  constructor(
    readonly id: string,
    readonly kind: Kind,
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
    take?.sourceEnded(this.id);
    this.release();
  }

  abstract receive(data: T): void;
  release() {}
  close() {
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
        this.take.checkEnded();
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

  /** Queues a copy of the frame, stamped now (or `at`). */
  write(frame: VideoFrame | null, at?: number) {
    if (!frame || this.closed || (at === undefined && !this.take.clock.running)) return;
    // The encoder can't keep up: skip this one. Never skip a frame someone asked for.
    if (at === undefined && this.pending > 3) return;
    const timestamp = Math.max(at ?? this.take.clock.time, this.last + 0.001);
    this.last = timestamp;
    const sample = new VideoSample(frame.clone(), { timestamp });
    this.enqueue(async () => {
      try {
        if (this.closed && !this.source) return;
        this.source ??= await this.prepare(sample);
        await this.source.add(sample);
      } finally {
        sample.close();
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

  private async prepare(sample: VideoSample) {
    const scale = Math.min(1, MAX_SIDE / Math.max(sample.displayWidth, sample.displayHeight));
    const width = Math.max(2, Math.floor((sample.displayWidth * scale) / 2) * 2);
    const height = Math.max(2, Math.floor((sample.displayHeight * scale) / 2) * 2);
    const quality = new Quality({ quality: "high", preferBitrate: true });
    const codec = await getFirstEncodableVideoCodec(["avc", "vp9", "vp8"], { width, height, quality });
    if (!codec) throw new Error("This browser can't encode video");
    const source = new VideoSampleSource({
      codec,
      quality,
      keyFrameInterval: 1, // quick seeking in the editor
      latencyMode: "realtime",
      sizeChangeBehavior: "contain", // windows get resized
      transform: { width, height },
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
  private head = 0;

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
  private lanes: Lane[];
  private saving: Promise<unknown> = Promise.resolve();
  private toldEnded = false;
  private unlock = () => {};

  private constructor(
    readonly session: Session,
    readonly dir: FileSystemDirectoryHandle,
  ) {
    this.lanes = session.sources.map((meta) =>
      meta.kind === "audio" ? new AudioLane(meta, this) : new VideoLane(meta, this),
    );
  }

  static async start(m: Extract<ToWorker, { type: "start" }>) {
    const session: Session = {
      id: m.id,
      name: m.name,
      createdAt: Date.now(),
      status: "recording",
      duration: 0,
      sources: m.sources.map((s) => ({ ...s, file: `${s.id}.mkv`, end: Infinity })),
    };
    const t = new Take(session, await sessionDir(m.id, true));
    await new Promise<void>((locked) =>
      navigator.locks.request(lockName(m.id), () => {
        locked();
        return new Promise<void>((release) => (t.unlock = release));
      }),
    );
    await t.save();
    t.run();
    t.thumbnail().catch((e) => console.warn("No thumbnail", e));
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
    if (this.clock.running) for (const lane of this.videos()) lane.heartbeat(lane.frame());
  }

  sourceEnded(id: string) {
    this.lane(id)?.finish(this.clock.time);
    this.checkEnded();
  }

  /** Done when the last screen goes; or, without screens, the last of anything. */
  checkEnded() {
    const screens = this.lanes.filter((l) => l.meta.kind === "screen");
    const matter = screens.length ? screens : this.lanes;
    if (this.toldEnded || !matter.every((l) => l.closed)) return;
    this.toldEnded = true;
    post({ type: "allEnded" });
  }

  save() {
    const json = structuredClone(this.session);
    this.saving = this.saving.catch(() => {}).then(() => saveSession(json));
    return this.saving;
  }

  async stop(): Promise<Session> {
    this.clock.pause();
    const duration = this.clock.time;
    await Promise.all(this.lanes.map((l) => l.finish(duration)));

    const { session } = this;
    session.duration = duration;
    session.status = "saved";
    // Screens are asked for their sound, but often make none. Don't keep a row of nothing.
    const caught = (s: SourceMeta) => (s.kind === "audio" ? s.peaks?.some((p) => p > 0) : s.width);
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

  private async thumbnail() {
    const videos = this.videos();
    const frame = (videos.find((v) => v.meta.kind === "screen" && v.frame()) ?? videos.find((v) => v.frame()))?.frame();
    if (!frame) return;
    const width = 480;
    const canvas = new OffscreenCanvas(width, Math.round((width * frame.displayHeight) / frame.displayWidth));
    canvas.getContext("2d")!.drawImage(frame, 0, 0, canvas.width, canvas.height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    const out = await (await this.dir.getFileHandle("thumb.jpg", { create: true })).createWritable();
    await out.write(blob);
    await out.close();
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
  post({ type: "tick", time: take?.clock.time ?? 0, levels });
}, 100);

async function handle(m: ToWorker) {
  switch (m.type) {
    case "add":
      taps.set(m.id, m.kind === "audio" ? new AudioTap(m.id, m.kind, m.readable as any) : new VideoTap(m.id, m.kind, m.readable as any));
      break;
    case "remove":
      taps.get(m.id)?.close();
      taps.delete(m.id);
      break;
    case "start":
      take = await Take.start(m);
      post({ type: "started" });
      // Anything that ended while we were getting going.
      for (const { id } of m.sources) if (taps.get(id)?.ended !== false) take.sourceEnded(id);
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
