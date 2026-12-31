import { CanvasSink } from "mediabunny";
import { h, time } from "../lib/dom";
import {
  after,
  BACKGROUNDS,
  type Background,
  backgroundOf,
  type Edit,
  indexAt,
  join,
  MIN_SECTION,
  moveBoundary,
  outputDuration,
  patch,
  SHAPES,
  shapeOf,
  solo,
  SPEEDS,
  split,
  toggleSource,
} from "../lib/edit";
import { outputSize } from "../lib/layout";
import { loadSession, readFile, readJson, saveSession, writeJson } from "../store";
import { isVideo, PEAKS_PER_SECOND, sizeAt, type SourceMeta } from "../types";
import { type Media, openMedia, type VideoMedia } from "./media";
import { Player } from "./player";
import { loadEdit } from "./poster";
import { suggestButton } from "./suggest";
import type { RenderMessage, RenderRequest } from "./render.worker";

type Rendered = { file: string; edit: string };

/** The editor: a preview above a single timeline, with a row for each source. */
export async function editView(id: string) {
  const session = await loadSession(id);
  if (!session || session.status !== "saved") {
    return {
      el: h(
        "div",
        { className: "home" },
        h("a", { href: "#", className: "home-link" }, "← Boom"),
        h("output", {}, session ? "That's still being recorded, in another tab." : "Couldn't find that recording."),
      ),
      close() {},
    };
  }

  const { duration } = session;
  const media = await openMedia(session);
  const videoIds = session.sources.filter(isVideo).map((s) => s.id);

  let edit = await loadEdit(session);
  const undos: Edit[] = [];
  const redos: Edit[] = [];

  // Saving: soon after each change, one write at a time.
  let saveTimer = 0;
  let saving: Promise<unknown> = Promise.resolve();
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = 0;
    const value = edit;
    saving = saving.then(() => writeJson(id, "edit.json", value)).catch((e) => console.error("Couldn't save", e));
  };

  let nameTimer = 0;
  const saveName = () => {
    clearTimeout(nameTimer);
    nameTimer = 0;
    saving = saving.then(() => saveSession(session)).catch((e) => console.error("Couldn't save", e));
  };

  /** Everything that changes the edit comes through here. Drags pass `from`, to undo in one go. */
  function change(to: Edit, from = edit) {
    if (to === from) return;
    undos.push(from);
    redos.length = 0;
    show(to);
  }
  function show(to: Edit) {
    edit = to;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(save, 300);
    draw();
    if (player.playing) {
      player.pause();
      player.play();
    } else player.refresh();
  }
  function step(from: Edit[], to: Edit[]) {
    const e = from.pop();
    if (!e) return;
    to.push(edit);
    show(e);
  }

  const canvas = h("canvas", { className: "preview" });
  const player = new Player(media, canvas, () => edit);
  const here = () => indexAt(edit, player.time);

  // ---- Look: buttons beside the preview that step through the options

  const backgroundB = h("button", {
    onclick: () =>
      change({ ...edit, background: after(Object.keys(BACKGROUNDS) as Background[], backgroundOf(edit)) }),
  }, h("i"));
  const shapeB = h("button", { onclick: () => change({ ...edit, shape: after(SHAPES, shapeOf(edit)) }) }, h("i"));

  function drawLook() {
    const [background, shape] = [backgroundOf(edit), shapeOf(edit)];
    const { width, height } = outputSize(session!.sources, shape);
    canvas.style.setProperty("--ratio", String(width / height));
    backgroundB.title = backgroundB.ariaLabel = `Background: ${background}`;
    backgroundB.style.setProperty("--colour", BACKGROUNDS[background]);
    shapeB.title = shapeB.ariaLabel = `Shape: ${shape === "auto" ? "as recorded" : shape}`;
    shapeB.style.setProperty("--ratio", String(width / height));
  }

  // ---- Header

  const name = h("input", {
    className: "title",
    value: session.name,
    ariaLabel: "Recording title",
    spellcheck: false,
    autocomplete: "off",
    // Password managers go their own way: 1Password, LastPass, Bitwarden, Dashlane.
    data: { "1pIgnore": "", lpignore: "true", bwignore: "", formType: "other" },
  });
  const suggester = suggestButton(media, () => edit, name);
  name.oninput = () => {
    session.name = name.value.trim() || session.name; // never left blank
    clearTimeout(nameTimer);
    nameTimer = window.setTimeout(saveName, 300);
  };
  name.onchange = () => {
    name.value = session.name;
    if (nameTimer) saveName();
  };
  name.onkeydown = (e) => {
    // Braces matter: returning false from here would block the key.
    if (e.key === "Enter" || e.key === "Escape") name.blur();
  };

  const renderBox = h("div", { className: "render" });

  // ---- Tools. They act on the section under the playhead.

  const button = (label: string, title: string, onclick: () => void) => h("button", { title, onclick }, label);
  const actions = {
    split: () => change(split(edit, player.time)),
    cut: () => change(patch(edit, here(), { cut: !edit.sections[here()].cut })),
    join: () => change(join(edit, here())),
    speed: (speed: number) => change(patch(edit, here(), { speed })),
    undo: () => step(undos, redos),
    redo: () => step(redos, undos),
  };
  const play = button("Play", "Space", () => player.toggle());
  const splitB = button("Split", "S", actions.split);
  const cutB = button("Cut", "X", actions.cut);
  const joinB = button("Join", "J: join with the section before", actions.join);
  const speeds = SPEEDS.map((s) =>
    h("button", { title: "F: next speed", data: { speed: String(s) }, onclick: () => actions.speed(s) }, `${s}×`),
  );
  const undoB = button("Undo", "⌘Z / Ctrl+Z", actions.undo);
  const redoB = button("Redo", "⇧⌘Z / Ctrl+Shift+Z", actions.redo);
  const now = h("time");
  const total = h("span", { className: "total" });

  // ---- Timeline

  const pc = (t: number) => `${(t / duration) * 100}%`;
  const head = h("div", { className: "row head" });
  const cells = new Map<string, HTMLElement>();
  const strips = new Map<string, HTMLCanvasElement>();
  const boundaries = h("div", { className: "over" });
  const playhead = h("div", { className: "playhead" });

  const rows = session.sources.map((source) => {
    const strip = h("canvas");
    const row = h("div", { className: `row ${source.kind}` }, strip, h("div", { className: "cells" }));
    strips.set(source.id, strip);
    cells.set(source.id, row.lastElementChild as HTMLElement);
    return row;
  });
  const labels = h(
    "div",
    { className: "labels" },
    h("div", { className: "row head" }),
    ...session.sources.map((s) =>
      isVideo(s)
        ? h(
            "button",
            {
              className: `row ${s.kind}`,
              title: "Show only this in the current section (again for everything)",
              onclick: () => change(solo(edit, here(), s.id, videoIds)),
            },
            h("span", {}, s.name),
          )
        : h("div", { className: `row ${s.kind}`, title: s.name }, h("span", {}, s.name)),
    ),
  );
  const track = h("div", { className: "track" }, head, ...rows, h("div", { className: "over" }, playhead), boundaries);
  const timeline = h("div", { className: "timeline" }, labels, track);

  const timeAt = (e: PointerEvent) => {
    const box = track.getBoundingClientRect();
    return Math.min(duration, Math.max(0, ((e.clientX - box.left) / box.width) * duration));
  };
  function drag(target: HTMLElement, e: PointerEvent, move: (t: number) => void, end = () => {}) {
    e.preventDefault();
    target.setPointerCapture(e.pointerId);
    target.onpointermove = (e) => move(timeAt(e));
    target.onpointerup = target.onpointercancel = () => {
      target.onpointermove = target.onpointerup = target.onpointercancel = null;
      end();
    };
  }
  head.onpointerdown = (e) => {
    player.seek(timeAt(e));
    drag(head, e, (t) => player.seek(t));
  };

  function draw() {
    const { sections } = edit;
    head.replaceChildren(
      ...sections.map((s) =>
        h(
          "div",
          { className: s.cut ? "section cut" : "section", style: `left:${pc(s.start)};width:${pc(s.end - s.start)}` },
          s.cut ? "cut" : s.speed > 1 ? `${s.speed}×` : time((s.end - s.start) / s.speed, true),
        ),
      ),
    );
    for (const source of session!.sources) {
      cells.get(source.id)!.replaceChildren(
        ...sections.map((s, i) => {
          const on = s.on.includes(source.id);
          return h("button", {
            className: `cell${on ? "" : " off"}${s.cut ? " cut" : ""}${!isVideo(source) && s.speed > 1 ? " silent" : ""}`,
            style: `left:${pc(s.start)};width:${pc(s.end - s.start)}`,
            title: `${on ? "Hide" : "Show"} ${source.name} here`,
            ariaPressed: String(on),
            onclick: () => change(toggleSource(edit, i, source.id)),
          });
        }),
      );
    }
    boundaries.replaceChildren(
      ...sections.slice(1).map((s, n) => {
        const i = n + 1;
        const handle = h("div", { className: "handle", title: "Drag to adjust", style: `left:${pc(s.start)}` });
        handle.onpointerdown = (e) => {
          player.pause();
          const before = edit;
          let after = edit;
          drag(
            handle,
            e,
            (t) => {
              after = moveBoundary(before, i, t);
              // Redrawing would replace the handle being held, so just move things for now.
              const at = after.sections[i].start;
              handle.style.left = pc(at);
              player.seek(at);
            },
            () => change(after, before),
          );
        };
        return handle;
      }),
    );
    total.textContent = `→ ${time(outputDuration(edit), true)}`;
    undoB.disabled = !undos.length;
    redoB.disabled = !redos.length;
    tick();
    drawLook();
    drawRender();
  }

  function tick() {
    const i = here();
    const s = edit.sections[i];
    const t = player.time;
    playhead.style.left = pc(t);
    now.textContent = time(t, true);
    play.textContent = player.playing ? "Pause" : "Play";
    splitB.disabled = t - s.start < MIN_SECTION || s.end - t < MIN_SECTION;
    joinB.disabled = i === 0;
    cutB.textContent = s.cut ? "Restore" : "Cut";
    speeds.forEach((b) => b.classList.toggle("on", b.dataset.speed === String(s.speed)));
    canvas.classList.toggle("cut", s.cut);
    [...head.children].forEach((el, n) => el.classList.toggle("current", n === i));
  }
  player.onChange = tick;

  // ---- Rendering

  let rendered = await readJson<Rendered>(id, "render.json");
  let worker: Worker | null = null;
  let progress = 0;
  let problem = "";
  let link: { url: string; key: string } | null = null;

  function startRender() {
    player.pause();
    problem = "";
    progress = 0;
    const key = JSON.stringify(edit);
    const w = (worker = new Worker(new URL("./render.worker.ts", import.meta.url), { type: "module" }));
    const finish = (error = "") => {
      w.terminate();
      if (worker !== w) return;
      worker = null;
      problem = error;
      drawRender();
    };
    w.onerror = (e) => finish(e.message || "Rendering failed");
    w.onmessage = async ({ data }: MessageEvent<RenderMessage>) => {
      if (data.type === "progress") {
        progress = data.done;
        drawRender();
      } else if (data.type === "failed") finish(data.message);
      else {
        rendered = { file: data.file, edit: key };
        await writeJson(id, "render.json", rendered);
        finish();
      }
    };
    // The old file is about to be overwritten.
    rendered = null;
    writeJson(id, "render.json", null);
    w.postMessage({ session: session!, edit } satisfies RenderRequest);
    drawRender();
  }

  function cancelRender() {
    worker?.terminate();
    worker = null;
    drawRender();
  }

  async function drawRender() {
    if (worker) {
      const percent = `${Math.floor(progress * 100)}%`;
      renderBox.replaceChildren(
        h("span", { className: "progress", style: `--done:${percent}` }, `Rendering ${percent}`),
        h("button", { className: "quiet", onclick: cancelRender }, "Cancel"),
      );
      return;
    }
    const key = JSON.stringify(edit);
    if (rendered?.edit === key) {
      if (link?.key !== key) {
        const file = await readFile(id, rendered.file);
        if (link) URL.revokeObjectURL(link.url);
        link = file && { url: URL.createObjectURL(file), key };
      }
      if (link) {
        const type = rendered.file.split(".").pop();
        const { url } = link;
        const download = h("a", { className: "button", href: url }, `Download ${type}`);
        download.onclick = () => {
          download.download = `${session!.name.replace(/[\\/:*?"<>|]+/g, "-")}.${type}`;
        };
        renderBox.replaceChildren(download);
        return;
      }
    }
    renderBox.replaceChildren(
      ...(problem ? [h("output", {}, problem)] : []),
      h("button", { onclick: startRender, disabled: !outputDuration(edit) }, "Render"),
    );
  }

  // ---- Keyboard

  function onkey(e: KeyboardEvent) {
    if (e.target instanceof HTMLInputElement) return;
    const key = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && key === "z") {
      e.preventDefault();
      return e.shiftKey ? actions.redo() : actions.undo();
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const jump = e.shiftKey ? 1 : 1 / 30;
    const does: Record<string, () => void> = {
      " ": () => player.toggle(),
      s: actions.split,
      x: actions.cut,
      j: () => here() && actions.join(),
      f: () => actions.speed(SPEEDS[(SPEEDS.indexOf(edit.sections[here()].speed) + 1) % SPEEDS.length]),
      arrowleft: () => player.seek(player.time - jump),
      arrowright: () => player.seek(player.time + jump),
      home: () => player.seek(0),
      end: () => player.seek(duration),
    };
    if (!does[key]) return;
    e.preventDefault(); // also stops space pressing the focused button
    does[key]();
  }
  const onhide = () => {
    if (!document.hidden) return;
    player.pause(); // drawing stops when hidden, so sound would run on alone
    if (saveTimer) save();
    if (nameTimer) saveName();
  };
  addEventListener("keydown", onkey);
  document.addEventListener("visibilitychange", onhide);

  const el = h(
    "div",
    { className: "editor" },
    h("header", {}, h("a", { href: "#", className: "home-link" }, "← Boom"), h("div", { className: "title-box" }, name, suggester.el), renderBox),
    h("div", { className: "viewer" }, canvas, h("div", { className: "look" }, backgroundB, shapeB)),
    h(
      "div",
      { className: "tools" },
      play,
      h("span", { className: "times" }, now, total),
      h("i"),
      splitB,
      cutB,
      joinB,
      h("span", { className: "speeds" }, ...speeds),
      h("i"),
      undoB,
      redoB,
    ),
    timeline,
  );

  draw();
  player.refresh();
  // Once it's on the page and has a size.
  let stopped = false;
  requestAnimationFrame(() => drawStrips(media, strips, duration, () => stopped));

  return {
    el,
    close() {
      stopped = true;
      if (saveTimer) save();
      if (nameTimer) saveName();
      suggester.close();
      worker?.terminate();
      removeEventListener("keydown", onkey);
      document.removeEventListener("visibilitychange", onhide);
      if (link) URL.revokeObjectURL(link.url);
      player.close();
      return saving;
    },
  };
}

async function drawStrips(
  media: Media,
  strips: Map<string, HTMLCanvasElement>,
  duration: number,
  stopped: () => boolean,
) {
  for (const canvas of strips.values()) {
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
  }
  for (const { meta } of media.audio) drawWave(strips.get(meta.id)!, meta, duration);
  for (const v of media.video) {
    try {
      await drawFilm(strips.get(v.meta.id)!, v, duration, stopped);
    } catch (e) {
      if (!stopped()) console.warn("No thumbnails for", v.meta.name, e);
    }
  }
}

async function drawFilm(canvas: HTMLCanvasElement, { meta, track }: VideoMedia, duration: number, stopped: () => boolean) {
  const ctx = canvas.getContext("2d")!;
  const { height } = canvas;
  const first = sizeAt(meta, meta.start);
  const width = Math.max(8, Math.round((height * (first.width ?? 16)) / (first.height ?? 9)));
  const from = (canvas.width * meta.start) / duration;
  const until = (canvas.width * meta.end) / duration;
  const xs = Array.from({ length: Math.ceil((until - from) / width) }, (_, i) => from + i * width);
  // Decoded with any unused part of the file, which is then left out.
  const scale = height / (first.height ?? 9);
  const sink = new CanvasSink(track, {
    width: Math.ceil((meta.width ?? 16) * scale),
    height: Math.ceil((meta.height ?? 9) * scale),
    fit: "fill",
    poolSize: 2,
  });
  let i = 0;
  for await (const picture of sink.canvasesAtTimestamps(xs.map((x) => (x / canvas.width) * duration))) {
    if (stopped()) return;
    const x = xs[i++];
    if (!picture) continue;
    const now = sizeAt(meta, (x / canvas.width) * duration);
    const [w, tall] = [(now.width ?? 16) * scale, (now.height ?? 9) * scale];
    // Fill the space, from the top left.
    const fill = Math.max(width / w, height / tall);
    const across = Math.min(width, until - x);
    ctx.drawImage(picture.canvas, 0, 0, across / fill, height / fill, x, 0, across, height);
  }
}

function drawWave(canvas: HTMLCanvasElement, { peaks = [] }: SourceMeta, duration: number) {
  const ctx = canvas.getContext("2d")!;
  const { width, height } = canvas;
  ctx.fillStyle = "#bf1bff";
  const bar = 2 * devicePixelRatio;
  for (let x = 0; x < width; x += bar * 2) {
    const at = (px: number) => Math.floor((px / width) * duration * PEAKS_PER_SECOND);
    let peak = 0;
    for (let i = at(x); i <= at(x + bar * 2); i++) peak = Math.max(peak, peaks[i] ?? 0);
    const size = Math.max(devicePixelRatio, Math.sqrt(peak / 100) * height * 0.9);
    ctx.fillRect(x, (height - size) / 2, bar, size);
  }
}
