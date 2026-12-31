import { poster } from "../edit/poster";
import { h, sureButton, time } from "../lib/dom";
import { deleteSession, listSessions } from "../store";
import type { Session } from "../types";
import { isSupported, type LiveSource, type Recorder } from "./recorder";

/** The front page: line up sources, record, and find past sessions. */
export function recordView(recorder: Recorder, open: (id: string) => void) {
  const stage = h("section", { className: "stage" });
  const past = h("section", { className: "past" });
  const el = h("div", { className: "home" }, stage, past);

  const tiles = new Map<string, HTMLElement>();
  const clock = h("time", { className: "clock" });
  const notice = h("output", { hidden: true });
  const urls: string[] = [];

  const complain = (text: string) => {
    notice.textContent = text;
    notice.hidden = !text;
  };

  async function add(what: () => Promise<void>) {
    complain("");
    try {
      await what();
    } catch (e) {
      const { name, message } = e as DOMException;
      if (name === "NotAllowedError" && /denied by user|dismissed/i.test(message)) return; // just closed the picker
      complain(
        name === "NotAllowedError" ? "The browser isn't allowed to do that. Check its site permissions."
        : name === "NotFoundError" ? "Couldn't find one of those."
        : message,
      );
    }
  }

  const adders = () =>
    h(
      "div",
      { className: "adders" },
      h("button", { onclick: () => add(() => recorder.addScreen()) }, "+ Screen"),
      h("button", { onclick: () => add(() => recorder.addDevice("camera")) }, "+ Camera"),
      h("button", { onclick: () => add(() => recorder.addDevice("audio")) }, "+ Mic"),
    );

  function tile(source: LiveSource) {
    let el = tiles.get(source.id);
    if (!el) {
      const picture =
        source.kind === "audio"
          ? h("div", { className: "meter" }, h("i"))
          : h("video", { autoplay: true, muted: true, playsInline: true, srcObject: new MediaStream([source.track]) });
      const label = h("figcaption", {}, h("span", { title: source.name }, source.name));
      const remove = h("button", { className: "remove", title: "Remove", onclick: () => recorder.remove(source.id) }, "×");
      el = h("figure", { data: { kind: source.kind } }, picture, label, remove);
      tiles.set(source.id, el);
      if (source.deviceId) chooser(source, label);
    }
    el.querySelector<HTMLElement>(".remove")!.hidden = recorder.active;
    el.querySelectorAll("select").forEach((s) => (s.disabled = recorder.active));
    el.classList.toggle("over", source.track.readyState === "ended" || !!source.problem);
    if (source.problem) el.title = source.problem;
    return el;
  }

  /** Swaps the name for a menu when there's more than one camera or mic. */
  async function chooser(source: LiveSource, label: HTMLElement) {
    const kind = source.kind as "camera" | "audio";
    const current = source.deviceId;
    const want = kind === "camera" ? "videoinput" : "audioinput";
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === want && d.label);
    if (devices.length < 2) return;
    const select = h(
      "select",
      { ariaLabel: "Device", disabled: recorder.active },
      ...devices.map((d) => h("option", { value: d.deviceId, selected: d.deviceId === current }, d.label)),
    );
    select.onchange = () =>
      add(async () => {
        await recorder.addDevice(kind, select.value);
        recorder.remove(source.id);
      });
    label.replaceChildren(select);
  }

  const big = (label: string, onclick: () => void, disabled = false) =>
    h("button", { className: "big", onclick, disabled }, label);

  function controls() {
    switch (recorder.state) {
      case "idle":
        return [adders()];
      case "ready":
        return [big("Record", recorder.record), adders()];
      case "starting":
      case "recording":
      case "pausing":
        return [clock, big("Pause", recorder.pause, !recorder.can("PAUSE")), big("Stop", recorder.stop)];
      case "paused":
      case "resuming":
        return [clock, big("Resume", recorder.resume, !recorder.can("RESUME")), big("Stop", recorder.stop)];
      case "stopping":
        return [clock, big("Saving…", () => {}, true)];
      case "failed":
        return [
          h("output", {}, `${recorder.error}. Anything recorded so far is saved below.`),
          big("OK", recorder.dismiss),
        ];
    }
  }

  function draw() {
    for (const id of tiles.keys()) if (!recorder.sources.some((s) => s.id === id)) tiles.delete(id);
    const sources = h("div", { className: "sources" }, ...recorder.sources.map(tile));
    stage.replaceChildren(h("div", { className: "controls" }, ...controls()), notice, sources);
    past.hidden = recorder.active;
    if (recorder.state === "failed") drawPast();
    tick();
  }

  function tick() {
    clock.textContent = time(recorder.time);
    for (const [id, el] of tiles) {
      const bar = el.querySelector<HTMLElement>(".meter i");
      if (bar) bar.style.transform = `scaleY(${Math.sqrt(recorder.levels[id] ?? 0)})`;
    }
  }

  async function drawPast() {
    const sessions = await listSessions();
    urls.splice(0).forEach(URL.revokeObjectURL);
    const pictures = sessions.map(() => h("div", { className: "blank" }));
    past.replaceChildren(...sessions.map((s, i) => card(s, pictures[i])));
    // One at a time, as some may need drawing.
    for (const [i, session] of sessions.entries()) {
      if (!pictures[i].isConnected) continue;
      const blob = await poster(session).catch((e) => console.warn("No picture for", session.name, e));
      if (!blob || !pictures[i].isConnected) continue;
      const src = URL.createObjectURL(blob);
      urls.push(src);
      pictures[i].replaceWith(h("img", { src, alt: "" }));
    }
  }

  function card(session: Session, picture: HTMLElement) {
    return h(
      "article",
      {},
      h(
        "a",
        { href: `#${session.id}` },
        picture,
        h("strong", {}, session.name),
        h("small", {}, time(session.duration), session.recovered && " · recovered"),
      ),
      sureButton("Delete", "quiet", async () => {
        await deleteSession(session.id);
        drawPast();
      }),
    );
  }

  if (!isSupported()) {
    stage.append(h("output", {}, "Recording needs a desktop version of Chrome or Edge."));
  } else {
    recorder.onChange = draw;
    recorder.onTick = tick;
    recorder.onSaved = (session) => open(session.id);
    draw();
  }
  drawPast();

  return {
    el,
    close() {
      recorder.onChange = recorder.onTick = () => {};
      urls.forEach(URL.revokeObjectURL);
    },
  };
}
