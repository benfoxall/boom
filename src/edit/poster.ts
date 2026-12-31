import { backgroundOf, type Edit, indexAt, initialEdit, isValidEdit, placed, shapeOf } from "../lib/edit";
import { outputSize } from "../lib/layout";
import { readFile, readJson, writeFile } from "../store";
import type { Session } from "../types";
import { compose, openMedia, visibleAt } from "./media";

const LONG_SIDE = 800;

export async function loadEdit(session: Session): Promise<Edit> {
  const saved = await readJson<Edit>(session.id, "edit.json");
  return isValidEdit(saved, session) ? saved : initialEdit(session);
}

/** A picture from the middle of the finished video, redrawn if the edit has changed since. */
export async function poster(session: Session): Promise<Blob | null> {
  const [existing, edited] = await Promise.all([
    readFile(session.id, "poster.jpg"),
    readFile(session.id, "edit.json"),
  ]);
  if (existing?.size && existing.lastModified >= (edited?.lastModified ?? 0)) return existing;

  const edit = await loadEdit(session);
  const media = await openMedia(session);
  try {
    if (!media.video.length) return null;
    const t = middle(edit) ?? session.duration / 2;
    const visible = visibleAt(media, edit.sections[indexAt(edit, t)].on, t);
    const samples = new Map(
      await Promise.all(visible.map(async (v) => [v.meta.id, await v.sink.getSample(t)] as const)),
    );

    const full = outputSize(session.sources, shapeOf(edit));
    const scale = Math.min(1, LONG_SIDE / Math.max(full.width, full.height));
    const size = { width: Math.round(full.width * scale), height: Math.round(full.height * scale) };
    const canvas = new OffscreenCanvas(size.width, size.height);
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    compose(ctx, { size, background: backgroundOf(edit), visible, time: t }, (id) => samples.get(id));
    samples.forEach((s) => s?.close());

    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    await writeFile(session.id, "poster.jpg", blob);
    return blob;
  } finally {
    media.close();
  }
}

/** The session time shown halfway through the finished video. */
function middle(edit: Edit) {
  const sections = placed(edit);
  const half = (sections.at(-1)?.outEnd ?? 0) / 2;
  const s = sections.find((s) => half < s.outEnd);
  return s && s.start + (half - s.outStart) * s.speed;
}
