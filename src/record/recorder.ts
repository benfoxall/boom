import { type Event, isActive, Machine, type State } from "../lib/machine";
import type { Kind, Session } from "../types";
import type { FromWorker, ToWorker } from "./protocol";

export type LiveSource = { id: string; kind: Kind; name: string; track: MediaStreamTrack; deviceId?: string; problem?: string; /** The screen whose sound this is. */ from?: string };

export const isSupported = () => "MediaStreamTrackProcessor" in window && "VideoEncoder" in window;
export const UNSUPPORTED = "Recording needs a desktop version of Chrome or Edge.";

/**
 * The page's side of recording: owns the live sources and the state machine,
 * and passes instructions to the worker that does the writing.
 */
export class Recorder {
  sources: LiveSource[] = [];
  time = 0;
  bytes = 0;
  private screens = 0;
  levels: Record<string, number> = {};
  error = "";

  /** State or sources changed. */
  onChange = () => {};
  onTick = () => {};
  onSaved = (_: Session) => {};

  private machine = new Machine((state, event) => this.entered(state, event));
  private worker = this.spawn();

  get state() {
    return this.machine.state;
  }
  get active() {
    return isActive(this.state);
  }

  private spawn() {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => this.receive(data);
    worker.onerror = (e) => this.fail(e.message || "The recorder crashed");
    return worker;
  }

  private tell(message: ToWorker, transfer: Transferable[] = []) {
    this.worker.postMessage(message, transfer);
  }

  // Buttons

  record = () => this.machine.send("RECORD");
  pause = () => this.machine.send("PAUSE");
  resume = () => this.live.length > 0 && this.machine.send("RESUME");
  stop = () => this.machine.send("STOP");
  private dismiss = () => this.machine.send("RESET");
  can = (event: Event) => this.machine.can(event);

  /** Sources are only taken on between open and close, which turns off any that are left. */
  open() {
    this.accepting = true;
  }
  close() {
    this.accepting = false;
    this.dismiss();
    this.releaseAll();
    this.sourcesChanged();
  }
  private accepting = false;

  /** Can sources come and go? They can while recording too. */
  get adjustable() {
    return this.accepting && this.state !== "stopping" && this.state !== "failed";
  }
  /** Sources that are still producing something. */
  get live() {
    return this.sources.filter((s) => s.track.readyState === "live" && !s.problem);
  }
  /** Recording always needs something to record. Pause to swap the last one. */
  removable(source: LiveSource) {
    if (!this.adjustable) return false;
    if (!this.active || this.state === "paused") return true;
    return this.live.some((s) => s !== source && s.from !== source.id);
  }

  // Sources

  /** Shows the browser's picker. Resolves once chosen, or quietly if cancelled. */
  async addScreen() {
    const controller = "CaptureController" in window ? new (window as any).CaptureController() : undefined;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      controller,
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: true,
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    } as DisplayMediaStreamOptions);
    try {
      // Stay here, there may be more to add.
      controller?.setFocusBehavior("no-focus-change");
    } catch {}
    const n = ++this.screens;
    let screen: string | undefined;
    for (const track of [...stream.getVideoTracks(), ...stream.getAudioTracks()]) {
      const surface = (track.getSettings() as { displaySurface?: string }).displaySurface;
      const what = { monitor: "Screen", window: "Window", browser: "Tab" }[surface ?? ""] ?? "Screen";
      if (track.kind === "video") screen = this.add("screen", readable(track.label) ?? `${what} ${n}`, track, { surface });
      else this.add("audio", `Sound ${n}`, track, { from: screen });
    }
  }

  async addDevice(kind: "camera" | "audio", deviceId?: string) {
    const device = deviceId ? { deviceId: { exact: deviceId } } : {};
    const stream = await navigator.mediaDevices.getUserMedia(
      kind === "camera"
        ? { video: { ...device, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } }
        : { audio: device },
    );
    const [track] = stream.getTracks();
    this.add(kind, track.label || (kind === "camera" ? "Camera" : "Microphone"), track, { deviceId: track.getSettings().deviceId });
  }

  private add(kind: Kind, name: string, track: MediaStreamTrack, { deviceId, surface, from }: { deviceId?: string; surface?: string; from?: string } = {}) {
    // The picker can outlast the state, or the page, it was opened in.
    if (!this.adjustable) {
      track.stop();
      return;
    }
    if (kind === "screen") track.contentHint = "detail";
    const id = crypto.randomUUID().slice(0, 8);
    const { readable } = new MediaStreamTrackProcessor({ track: track as any });
    this.tell({ type: "add", id, kind, name, surface, readable: readable as any }, [readable as any]);
    track.addEventListener("ended", () => {
      // While recording it stays listed: what it caught is still wanted.
      if (!this.active) this.remove(id);
      else this.onChange();
    });
    this.sources.push({ id, kind, name, track, deviceId, from });
    this.sourcesChanged();
    return id;
  }

  remove(id: string) {
    const source = this.sources.find((s) => s.id === id);
    if (!source || !this.removable(source)) return;
    // A screen takes its sound with it.
    const going = this.sources.filter((s) => s === source || s.from === id);
    going.forEach((s) => this.release(s));
    this.sources = this.sources.filter((s) => !going.includes(s));
    this.sourcesChanged();
  }

  private release({ id, track }: LiveSource) {
    track.stop();
    this.tell({ type: "remove", id });
  }

  private sourcesChanged() {
    this.machine.send(this.sources.length ? "HAS_SOURCES" : "NO_SOURCES");
    this.onChange();
  }

  private releaseAll() {
    this.screens = 0;
    this.sources.forEach((s) => this.release(s));
    this.sources = [];
  }

  // What each state means

  private entered(state: State, event: Event) {
    switch (event) {
      case "RECORD":
        this.time = this.bytes = 0;
        navigator.storage.persist?.();
        this.tell({
          type: "start",
          id: `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`,
          name: new Date().toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
          sources: this.sources.map((s) => s.id),
        });
        break;
      case "PAUSE":
        this.tell({ type: "pause" });
        break;
      case "RESUME":
        this.tell({ type: "resume" });
        break;
      case "STOP":
        this.tell({ type: "stop" });
        break;
      case "STOPPED":
        this.releaseAll();
        break;
      case "FAIL":
        // Start afresh with a new worker. Whatever reached the disk is
        // recovered from there, since this drops the recording's lock.
        this.sources.forEach((s) => s.track.stop());
        this.sources = [];
        this.worker.terminate();
        this.worker = this.spawn();
        break;
    }
    if (state !== "idle" || event !== "NO_SOURCES") this.onChange();
  }

  private fail(message: string) {
    this.error = message;
    this.machine.send("FAIL");
  }

  private receive(m: FromWorker) {
    switch (m.type) {
      case "started":
        this.machine.send("STARTED");
        break;
      case "paused":
        this.machine.send("PAUSED");
        break;
      case "resumed":
        this.machine.send("RESUMED");
        break;
      case "stopped":
        if (this.machine.send("STOPPED")) this.onSaved(m.session);
        break;
      case "allEnded":
        this.machine.send("STOP");
        break;
      case "sourceFailed": {
        const source = this.sources.find((s) => s.id === m.id);
        if (source) source.problem = m.message;
        this.onChange();
        break;
      }
      case "failed":
        this.fail(m.message);
        break;
      case "tick":
        this.time = m.time;
        this.bytes = m.bytes;
        this.levels = m.levels;
        this.onTick();
        break;
    }
  }
}

/** Track labels are often internal ids like "window:1234:0" or "web-contents-media-stream://…". */
const readable = (label: string) => (label && !/^(screen|window|web-contents-media-stream):/.test(label) ? label : null);
