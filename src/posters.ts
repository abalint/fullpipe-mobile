// The Series page's pictures (GET /series/<slug>/poster) and the Read page's
// covers (GET /manga/cover/<slug>, asked for as "manga:<slug>"), kept on the phone:
// each is downloaded once into app storage and read from there ever after,
// offline included. They have to be files: the app's pages are https and the
// server is plain http, and the phone's webview drops an http <img> without
// asking the server (2026-12-22). A picture that could not be fetched is
// tried again the next time its show is drawn.

import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { api } from "./api";

const key = (slug: string) => `fp.poster.${slug}`;
const AT_ONCE = 2; // the server cuts new pictures one at a time

function urlOf(slug: string): string {
  return slug.startsWith("manga:") ? api.mangaCoverUrl(slug.slice(6)) : api.seriesPosterUrl(slug);
}

const coming = new Map<string, Promise<string>>(); // slug → its path, once here
const waiting: (() => void)[] = [];
let running = 0;

async function fetchPoster(slug: string): Promise<string> {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
  try {
    // the native download does not make the folder, `recursive` or not
    await Filesystem.mkdir({ path: "posters", directory: Directory.Data, recursive: true })
      .catch(() => {}); // already there
    const path = `posters/${slug.replace(":", "_")}.jpg`;
    await Filesystem.downloadFile({
      url: urlOf(slug), path, directory: Directory.Data, recursive: true,
    });
    localStorage.setItem(key(slug), path);
    return path;
  } finally {
    const next = waiting.shift();
    if (next) next(); // hands its place on
    else running--;
  }
}

/** The picture's address for an <img>: the phone's copy, fetched first when
    there is none. Null when it cannot be had right now. */
export async function posterSrc(slug: string): Promise<string | null> {
  try {
    if (!Capacitor.isNativePlatform()) return urlOf(slug); // dev build in a browser
    let path = localStorage.getItem(key(slug));
    if (!path) {
      let p = coming.get(slug);
      if (!p) {
        p = fetchPoster(slug).finally(() => coming.delete(slug));
        coming.set(slug, p);
      }
      path = await p;
    }
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Data });
    return Capacitor.convertFileSrc(uri);
  } catch {
    return null;
  }
}

/** The kept copy would not open: forget it, so the next look fetches anew. */
export function forgetPoster(slug: string): void {
  localStorage.removeItem(key(slug));
}
