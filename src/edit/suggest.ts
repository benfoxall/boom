import { h } from "../lib/dom";
import { type Edit, placed } from "../lib/edit";
import { audioBuffers, type Media } from "./media";
import { still, through } from "./poster";

/**
 * Suggests titles with the browser's own AI model, where there is one:
 * https://developer.chrome.com/docs/ai/prompt-api
 * It runs on this computer. Without it there's no button, and nothing else changes.
 */
type Availability = "unavailable" | "downloadable" | "downloading" | "available";
type Input = { type: "text" | "image" | "audio"; languages?: string[] };
type Options = { expectedInputs: Input[]; expectedOutputs: Input[] };
type Part = { type: "text"; value: string } | { type: "image"; value: OffscreenCanvas } | { type: "audio"; value: AudioBuffer };
type Model = {
  prompt(messages: { role: "user"; content: Part[] }[], options: object): Promise<string>;
  destroy(): void;
};
type LanguageModel = {
  availability(options: Options): Promise<Availability>;
  create(options: Options & { signal: AbortSignal; monitor(m: EventTarget): void }): Promise<Model>;
};
const languageModel = () => (globalThis as { LanguageModel?: LanguageModel }).LanguageModel;

const FRAMES = [1 / 8, 3 / 8, 5 / 8, 7 / 8];
const FRAME_SIZE = 768;
const SOUND_SECONDS = 30;
const SOUND_RATE = 16000;

const wants = (...types: Input["type"][]): Options => ({
  expectedInputs: types.map((type) => (type === "text" ? { type, languages: ["en"] } : { type })),
  expectedOutputs: [{ type: "text", languages: ["en"] }],
});
const LOOK = wants("text", "image");
const LOOK_AND_LISTEN = wants("text", "image", "audio");

/** What this browser can do, if anything. Listening needs more of the computer than looking. */
async function ability(media: Media): Promise<{ options: Options; state: Availability } | null> {
  const model = languageModel();
  if (!model || !media.video.length) return null;
  try {
    const state = await model.availability(LOOK);
    if (state === "unavailable") return null;
    const listening = media.audio.length ? await model.availability(LOOK_AND_LISTEN).catch(() => "unavailable") : "unavailable";
    return { options: listening === state ? LOOK_AND_LISTEN : LOOK, state };
  } catch (e) {
    console.warn("No title suggestions", e);
    return null;
  }
}

/** The start of the finished video's sound, or null if there's nothing to hear. */
async function listen(media: Media, edit: Edit): Promise<AudioBuffer | null> {
  const sections = placed(edit).filter((s) => s.speed === 1 && s.outStart < SOUND_SECONDS);
  const length = Math.min(SOUND_SECONDS, sections.at(-1)?.outEnd ?? 0);
  if (length < 1) return null;
  const mix = new OfflineAudioContext(1, Math.ceil(length * SOUND_RATE), SOUND_RATE);
  for (const s of sections) {
    const end = Math.min(s.end, s.start + SOUND_SECONDS - s.outStart);
    for (const source of media.audio) {
      if (!s.on.includes(source.meta.id)) continue;
      for await (const { buffer, timestamp } of audioBuffers(source).buffers(s.start, end)) {
        const early = Math.max(0, s.start - timestamp);
        const node = new AudioBufferSourceNode(mix, { buffer });
        node.connect(mix.destination);
        node.start(s.outStart + Math.max(0, timestamp - s.start), early, Math.max(0, end - timestamp - early));
      }
    }
  }
  const sound = await mix.startRendering();
  return sound.getChannelData(0).some((v) => Math.abs(v) > 0.01) ? sound : null;
}

const instructions = (heard: boolean, avoid: string[]) =>
  [
    `These are frames from a short screen recording, in order${heard ? ", followed by some of its sound" : ""}.`,
    "Write a title for it, so that a colleague can tell what it shows.",
    "Use three to seven words, in sentence case. Be specific: name the app, page, feature or problem.",
    'Do not mention that it is a recording, video or screen, and leave out dates and quotation marks.',
    avoid.length > 0 && `Make it different from: ${avoid.join("; ")}.`,
  ]
    .filter(Boolean)
    .join(" ");

const SCHEMA = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

async function ask(model: Model, frames: OffscreenCanvas[], sound: AudioBuffer | null, avoid: string[], signal: AbortSignal) {
  const content: Part[] = [
    { type: "text", value: instructions(!!sound, avoid) },
    ...frames.map((value) => ({ type: "image" as const, value })),
    ...(sound ? [{ type: "audio" as const, value: sound }] : []),
  ];
  const reply = await model.prompt([{ role: "user", content }], { signal, responseConstraint: SCHEMA });
  const title = String(JSON.parse(reply).title ?? "").replace(/\s+/g, " ").replace(/^["'“”\s]+|["'“”.\s]+$/g, "").slice(0, 80);
  if (!title) throw new Error("The model had no suggestion");
  return title;
}

/** The sparkle in the title box. It stays hidden unless there's a model to ask. */
export function suggestButton(media: Media, edit: () => Edit, input: HTMLInputElement) {
  const button = h("button", { className: "quiet", title: "Suggest a title", ariaLabel: "Suggest a title" });
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3l2.2 6.8L19 12l-6.8 2.2L10 21l-2.2-6.8L1 12l6.8-2.2zM19 1l1 3 3 1-3 1-1 3-1-3-3-1 3-1z"/></svg>`;
  const note = h("div", { className: "note", hidden: true, role: "status" });
  const el = h("div", { className: "suggest", hidden: true }, button, note);

  let able: Awaited<ReturnType<typeof ability>> = null;
  let job: AbortController | null = null;
  let closed = false;
  const suggested: string[] = [];

  const say = (...content: (string | HTMLElement)[]) => {
    note.replaceChildren(...content.map((c) => (typeof c === "string" ? h("p", {}, c) : c)));
    note.hidden = !content.length;
  };

  const check = async () => {
    able = await ability(media);
    if (!closed) el.hidden = !able;
  };
  check();

  button.onclick = () => {
    if (job) return job.abort();
    if (!note.hidden) return say();
    if (able?.state === "available") return suggest();
    // The first time, there's a model to fetch. That's worth asking about.
    say(
      "Chrome can suggest a title using an AI model that runs on this computer. Your recording stays here. The model is a large, one-off download.",
      h("button", { onclick: suggest }, "Download"),
      h("button", { className: "quiet", onclick: () => say() }, "Not now"),
    );
  };

  async function suggest() {
    if (!able || job) return;
    say();
    const mine = (job = new AbortController());
    const { signal } = mine;
    const before = input.value;
    el.classList.add("busy");
    button.title = button.ariaLabel = "Stop suggesting";
    let model: Model | null = null;
    try {
      // Straight away: fetching the model is only allowed just after a click.
      const creating = languageModel()!.create({
        ...able.options,
        signal,
        monitor: (m) =>
          m.addEventListener("downloadprogress", (e) => {
            const { loaded } = e as ProgressEvent;
            if (!signal.aborted && able?.state !== "available")
              say(loaded < 1 ? `Downloading the model: ${Math.floor(loaded * 100)}%` : "Getting the model ready…");
          }),
      });
      creating.then((m) => signal.aborted && m.destroy(), () => {});
      const looking = (async () => {
        const frames: OffscreenCanvas[] = [];
        for (const part of FRAMES) {
          const t = through(edit(), part);
          if (t !== undefined) frames.push(await still(media, edit(), t, FRAME_SIZE));
        }
        return frames;
      })();
      const listening = able.options === LOOK_AND_LISTEN ? listen(media, edit()).catch(() => null) : null;
      const [made, frames, sound] = await Promise.all([creating, looking, listening]);
      model = made;
      say();
      if (!frames.length) throw new Error("Nothing to look at");
      const title = await ask(model, frames, sound, suggested, signal).catch((e) => {
        // Sound is the part most likely to be too much for it.
        if (signal.aborted || !sound) throw e;
        console.warn("Trying again without sound", e);
        return ask(made, frames, null, suggested, signal);
      });
      suggested.push(title);
      if (signal.aborted || input.value !== before) return; // they've thought of their own
      input.focus();
      input.select();
      // Typed in rather than assigned, so that undo brings the old title back.
      document.execCommand("insertText", false, title);
      input.select();
    } catch (e) {
      if (signal.aborted) say();
      else {
        console.warn("No suggestion", e);
        say("Couldn't come up with a title this time.");
      }
    } finally {
      model?.destroy();
      if (job === mine) job = null;
      el.classList.remove("busy");
      button.title = button.ariaLabel = "Suggest a title";
      if (!closed) check(); // it may have been downloaded now
    }
  }

  return {
    el,
    close() {
      closed = true;
      job?.abort();
    },
  };
}
