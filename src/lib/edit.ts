import type { Session } from "../types";

/**
 * An edit is the session's timeline divided into back-to-back sections.
 * Each says whether it's cut, how fast it plays, and which sources are on.
 * All operations are pure and return the same edit when there's nothing to do.
 */
export type Section = {
  start: number;
  end: number;
  cut: boolean;
  speed: number;
  on: string[];
};
export type Edit = { sections: Section[]; background?: Background; shape?: Shape };

/** What's behind the pictures. The first is the default. */
export const BACKGROUNDS = { green: "#00ffbb", white: "#ffffff", black: "#000000" };
export type Background = keyof typeof BACKGROUNDS;

/** The video's proportions. "auto" suits whatever was recorded. */
export const SHAPES = ["auto", "square", "portrait"] as const;
export type Shape = (typeof SHAPES)[number];

export const backgroundOf = (edit: Edit): Background =>
  edit.background && edit.background in BACKGROUNDS ? edit.background : "green";
export const shapeOf = (edit: Edit): Shape => (edit.shape && SHAPES.includes(edit.shape) ? edit.shape : "auto");

/** The next option round, for buttons that cycle. */
export const after = <T>(options: readonly T[], current: T) => options[(options.indexOf(current) + 1) % options.length];

export const MIN_SECTION = 0.1;
export const SPEEDS = [1, 2, 4, 8];

export const initialEdit = (session: Session): Edit => ({
  sections: [{ start: 0, end: session.duration, cut: false, speed: 1, on: session.sources.map((s) => s.id) }],
});

/** Guards against a missing, damaged or out of date saved edit. */
export function isValidEdit(edit: unknown, session: Session): edit is Edit {
  const sections = (edit as Edit | null)?.sections;
  if (!Array.isArray(sections) || !sections.length) return false;
  let at = 0;
  for (const s of sections) {
    if (s.start !== at || !(s.end > s.start) || !SPEEDS.includes(s.speed) || !Array.isArray(s.on)) return false;
    at = s.end;
  }
  return at === session.duration;
}

export function indexAt(edit: Edit, t: number): number {
  const i = edit.sections.findIndex((s) => t < s.end);
  return i < 0 ? edit.sections.length - 1 : i;
}

export function split(edit: Edit, t: number): Edit {
  const i = indexAt(edit, t);
  const s = edit.sections[i];
  if (t - s.start < MIN_SECTION || s.end - t < MIN_SECTION) return edit;
  return { ...edit, sections: edit.sections.toSpliced(i, 1, { ...s, end: t }, { ...s, start: t }) };
}

/** Joins section i with the one before it. The earlier section's settings win. */
export function join(edit: Edit, i: number): Edit {
  if (i < 1 || i >= edit.sections.length) return edit;
  const merged = { ...edit.sections[i - 1], end: edit.sections[i].end };
  return { ...edit, sections: edit.sections.toSpliced(i - 1, 2, merged) };
}

/** Moves the boundary between sections i-1 and i. */
export function moveBoundary(edit: Edit, i: number, t: number): Edit {
  const [a, b] = [edit.sections[i - 1], edit.sections[i]];
  if (!a || !b) return edit;
  const at = Math.min(Math.max(t, a.start + MIN_SECTION), b.end - MIN_SECTION);
  if (at === a.end) return edit;
  return { ...edit, sections: edit.sections.toSpliced(i - 1, 2, { ...a, end: at }, { ...b, start: at }) };
}

export function patch(edit: Edit, i: number, change: Partial<Pick<Section, "cut" | "speed" | "on">>): Edit {
  return { ...edit, sections: edit.sections.with(i, { ...edit.sections[i], ...change }) };
}

export function toggleSource(edit: Edit, i: number, id: string): Edit {
  const { on } = edit.sections[i];
  return patch(edit, i, { on: on.includes(id) ? on.filter((x) => x !== id) : [...on, id] });
}

/** Shows only this source, or everything in `ids` again if it was already alone. */
export function solo(edit: Edit, i: number, id: string, ids: string[]): Edit {
  const { on } = edit.sections[i];
  const others = on.filter((x) => !ids.includes(x));
  const alone = on.includes(id) && on.length === others.length + 1;
  return patch(edit, i, { on: [...others, ...(alone ? ids : [id])] });
}

/** A kept section, with where it lands in the finished video. */
export type Placed = Section & { outStart: number; outEnd: number };

export function placed(edit: Edit): Placed[] {
  let at = 0;
  return edit.sections
    .filter((s) => !s.cut)
    .map((s) => {
      const outStart = at;
      at += (s.end - s.start) / s.speed;
      return { ...s, outStart, outEnd: at };
    });
}

export const outputDuration = (edit: Edit) => placed(edit).at(-1)?.outEnd ?? 0;
