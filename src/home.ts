import { poster } from "./edit/poster";
import { h, sureButton, time } from "./lib/dom";
import { isSupported, UNSUPPORTED } from "./record/recorder";
import { deleteSession, listSessions } from "./store";
import type { Session } from "./types";

/** The front page: start something new, or go back to a past session. */
export function homeView() {
  const start = h("button", { className: "big start", title: "New recording", ariaLabel: "New recording" });
  start.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h17M12 4l8 8-8 8" /></svg>`;
  start.onclick = () => (location.hash = "new");

  const past = h("section", { className: "past" });
  const el = h(
    "div",
    { className: "home" },
    isSupported()
      ? start
      : h("output", {}, UNSUPPORTED),
    past,
  );
  const urls: string[] = [];

  async function draw() {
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
        draw();
      }),
    );
  }

  draw();
  return { el, close: () => urls.forEach(URL.revokeObjectURL) };
}
