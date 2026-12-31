# Boom

Record your screens, camera and microphone, tidy up the result, and share the video.
It all happens in the browser: nothing is uploaded.

**https://benjaminbenben.com/boom/** (desktop Chrome or Edge)

## How it works

1. **Start**, and add sources. Any number of screens, windows, tabs, cameras and microphones.
2. **Record.** Everything starts together. Pause and resume as you like, and add or remove
   sources as you go. It stops when you press Stop, or when the last shared screen closes (unless paused).
3. **Edit.** The timeline has a row for each source. Split it into sections, then for each one choose
   which sources show, cut it, or fast forward it (which also silences it). The buttons beside the preview change the background and shape.
   In Chrome with [built-in AI](https://developer.chrome.com/docs/ai/prompt-api), the sparkle in the title
   box suggests a title. The model runs on your computer, and nothing happens until you press it.
4. **Render** to an MP4 (WebM in browsers that can't encode H.264).

Sessions stay in the browser until you delete them, each with its one edit. If the tab closes or
crashes mid-recording, the session is recovered next time, less the last second or two.

| Key | | Key | |
| --- | --- | --- | --- |
| Space | Play / pause | ← → | One frame (with Shift, one second) |
| S | Split | Home, End | Start, end |
| X | Cut / restore | ⌘Z, ⇧⌘Z | Undo, redo |
| J | Join with the section before | F | Next speed |

## Development

```sh
npm install
npm run dev
npm test
npm run build
```

Pushing to `main` deploys to GitHub Pages. The repository's Pages source needs to be "GitHub Actions".

- `src/lib/machine.ts`: the recording state machine. Anything it doesn't list is ignored.
- `src/record/worker.ts`: writes each source to its own file, stamped by one shared clock.
- `src/lib/edit.ts`: the edit, as back-to-back sections, and the operations on it.
- `src/edit/media.ts`: `compose` draws a frame, for both the preview and the render.
- `src/store.ts`: what's kept in OPFS, and recovery.

Reading, writing and encoding video is by [Mediabunny](https://mediabunny.dev).
