# Boom

A tool for recording screens, cameras and microphones in the browser, then editing them into one
video. It's the successor to [recorder](https://github.com/benfoxall/recorder).

https://benjaminbenben.com/boom/ (desktop Chrome or Edge)

![The edit page: a preview of two windows and a camera, above a timeline with a row for each source](docs/edit.png)

Everything is stored in the browser. Nothing is uploaded, and recordings stay on your computer until
you delete them (clearing the site's data deletes them too).

## How it works

**Recording.** Each source is encoded as it arrives and written to its own `.mkv` file in the browser's
[origin private file system](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)
(OPFS). They share one clock, which stops while paused, so they line up afterwards. The files are
written as the recording goes, so if the tab crashes, what was saved can be recovered.

```
sessions/<id>/
  session.json    what was recorded, and when each source started and ended
  <source>.mkv    the raw media, one file per source
  edit.json       the edit
```

**Editing.** The raw files are never changed. An edit is a list of sections, each saying which sources
to show, how fast to play, and whether it's cut. There's one edit per session.

**Rendering.** The raw files are decoded, drawn together frame by frame following the edit, and exported
as an MP4 (or WebM if the browser can't encode H.264).

[Mediabunny](https://mediabunny.dev) does the reading, writing and encoding of media files. The title
suggestions use [Chrome's built-in AI](https://developer.chrome.com/docs/ai/prompt-api), which runs
locally, and only appear where that's available.

## Development

```sh
npm install
npm run dev
npm test
npm run build
```

Pushing to `main` deploys to GitHub Pages.
