import { backgroundOf, type Edit, indexAt, initialEdit, isValidEdit, placed, shapeOf } from "../lib/edit";
import { outputSize } from "../lib/layout";
import { readFile, readJson, writeFile } from "../store";
import type { Session } from "../types";
import { compose, type Media, openMedia, visibleAt } from "./media";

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
    const canvas = await still(media, edit, through(edit, 0.5) ?? session.duration / 2, LONG_SIDE);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    await writeFile(session.id, "poster.jpg", blob);
    return blob;
  } finally {
    media.close();
  }
}

/** One frame of the finished video, no more than `longSide` pixels either way. */
export async function still(media: Media, edit: Edit, t: number, longSide: number) {
  const visible = visibleAt(media, edit.sections[indexAt(edit, t)].on, t);
  const samples = new Map(
    await Promise.all(visible.map(async (v) => [v.meta.id, await v.sink.getSample(t)] as const)),
  );

  const full = outputSize(media.session.sources, shapeOf(edit));
  const scale = Math.min(1, longSide / Math.max(full.width, full.height));
  const size = { width: Math.round(full.width * scale), height: Math.round(full.height * scale) };
  const canvas = new OffscreenCanvas(size.width, size.height);
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  compose(ctx, { size, background: backgroundOf(edit), visible, time: t }, (id) => samples.get(id));
  samples.forEach((s) => s?.close());
  return canvas;
}

/** The session time shown a given part of the way (0-1) through the finished video. */
export function through(edit: Edit, part: number) {
  const sections = placed(edit);
  const at = (sections.at(-1)?.outEnd ?? 0) * part;
  const s = sections.find((s) => at < s.outEnd);
  return s && s.start + (at - s.outStart) * s.speed;
}
