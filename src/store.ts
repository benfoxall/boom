import { BlobSource, Input, MATROSKA } from "mediabunny";
import type { Session } from "./types";

/**
 * Everything lives in the browser's private file system (OPFS):
 *
 *   sessions/<id>/session.json   what was recorded
 *   sessions/<id>/<source>.mkv   one file per source
 *   sessions/<id>/edit.json      the session's one edit
 *   sessions/<id>/poster.jpg     its picture on the front page
 *   sessions/<id>/render.json    the last render, and the edit it came from
 *
 * Used from both the page and the workers.
 */
const root = async (create = false) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle("sessions", { create });

export const sessionDir = async (id: string, create = false) => (await root(create)).getDirectoryHandle(id, { create });

/** Held for as long as a session is being recorded, whichever tab that's in. */
export const lockName = (id: string) => `boom-recording-${id}`;

export async function writeFile(id: string, name: string, data: string | Blob) {
  const file = await (await sessionDir(id)).getFileHandle(name, { create: true });
  const out = await file.createWritable();
  await out.write(data);
  await out.close();
}

export const writeJson = (id: string, name: string, value: unknown) => writeFile(id, name, JSON.stringify(value));

export async function readFile(id: string, name: string): Promise<File | null> {
  try {
    return await (await (await sessionDir(id)).getFileHandle(name)).getFile();
  } catch {
    return null;
  }
}

export async function readJson<T>(id: string, name: string): Promise<T | null> {
  try {
    const file = await readFile(id, name);
    return file && (JSON.parse(await file.text()) as T);
  } catch {
    return null;
  }
}

export const saveSession = (s: Session) => writeJson(s.id, "session.json", s);

export const deleteSession = async (id: string) => (await root()).removeEntry(id, { recursive: true });

export async function listSessions(): Promise<Session[]> {
  const sessions: Session[] = [];
  try {
    for await (const [id, handle] of (await root()).entries()) {
      if (handle.kind !== "directory") continue;
      const session = await loadSession(id);
      if (session?.status === "saved") sessions.push(session);
    }
  } catch (e) {
    if ((e as DOMException).name !== "NotFoundError") throw e;
  }
  return sessions.sort((a, b) => b.createdAt - a.createdAt);
}

/** Reads a session, first repairing it if its recording was interrupted. */
export async function loadSession(id: string): Promise<Session | null> {
  const session = await readJson<Session>(id, "session.json");
  for (const s of session?.sources ?? []) s.start ??= 0; // from before sources could be added late
  if (!session || session.status === "saved") return session;
  const { held = [] } = await navigator.locks.query();
  if (held.some((l) => l.name === lockName(id))) return session; // still recording
  return recover(session);
}

/** The tab closed or crashed mid-recording: work out what made it to disk. */
async function recover(session: Session): Promise<Session | null> {
  const sources: Session["sources"] = [];
  for (const source of session.sources) {
    const file = await readFile(session.id, source.file);
    if (!file?.size) continue;
    using input = new Input({ source: new BlobSource(file), formats: [MATROSKA] });
    try {
      const end = await input.computeDuration();
      if (!(end > source.start)) continue;
      sources.push({ ...source, end });
    } catch (e) {
      console.warn("Couldn't recover", source.name, e);
    }
  }
  if (!sources.length) return null;
  const recovered: Session = {
    ...session,
    sources,
    status: "saved",
    recovered: true,
    duration: Math.max(...sources.map((s) => s.end)),
  };
  await saveSession(recovered);
  return recovered;
}

/** Turns stream writes into in-place file writes, which survive a crash. */
export async function openForWriting(dir: FileSystemDirectoryHandle, name: string) {
  const handle = await dir.getFileHandle(name, { create: true });
  const access: SyncAccessHandle = await (handle as any).createSyncAccessHandle();
  access.truncate(0);
  let open = true;
  let bytes = 0;
  return {
    /** How much has been written. */
    get bytes() {
      return bytes;
    },
    writable: new WritableStream<{ data: Uint8Array<ArrayBuffer>; position: number }>({
      write({ data, position }) {
        bytes = Math.max(bytes, position + data.byteLength);
        const written = access.write(data, { at: position });
        if (written < data.byteLength) throw new DOMException("Ran out of disk space", "QuotaExceededError");
      },
    }),
    close() {
      if (!open) return;
      open = false;
      access.flush();
      access.close();
    },
  };
}

// Only exists in workers, so it's missing from the DOM types.
type SyncAccessHandle = {
  write(data: BufferSource, options?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};
