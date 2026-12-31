import { editView } from "./edit/view";
import { homeView } from "./home";
import { time } from "./lib/dom";
import { Recorder } from "./record/recorder";
import { recordView } from "./record/view";

const app = document.getElementById("app")!;
const recorder = new Recorder();

let view: { el: HTMLElement; close(): unknown } | null = null;
let turn = 0;

/** #new is for recording, #<session id> is the editor, and nothing is the front page. */
async function route() {
  const id = location.hash.slice(1);
  if (recorder.active) {
    // Don't wander off mid-recording.
    history.replaceState(null, "", "#new");
    return;
  }
  const mine = ++turn;
  const leaving = view;
  view = null;
  await leaving?.close(); // the front page wants the latest edit
  if (mine !== turn) return;
  const made = !id
    ? homeView()
    : id === "new"
      ? recordView(recorder, (id) => location.replace(`#${id}`))
      : await editView(id);
  if (mine !== turn) return made.close();
  view = made;
  app.replaceChildren(view.el);
}

// The page itself says what's going on: its colour up close, its title from other tabs.
function status() {
  const { state } = recorder;
  document.body.dataset.state = state;
  document.title =
    state === "paused" ? `❚❚ ${time(recorder.time)}` : recorder.active ? `● ${time(recorder.time)}` : "Boom";
}
setInterval(status, 200);

addEventListener("hashchange", route);
addEventListener("beforeunload", (e) => {
  if (recorder.active) e.preventDefault();
});
route();
