// Setlist: songs saved on this device, each with its own tempo, beats per bar, subdivision and accents.
// Pure data handling only: validation, the share-link encoding and the export file format.

import { cleanAccents, type Accent } from './grid';

export interface Song {
  name: string;
  bpm: number;
  beatsPerBar: number;
  subdivision: number;
  accents: Accent[];
}

export const MAX_SONGS = 100;
export const SONG_NAME_MAX = 40;

/** A valid song, or undefined. Used for saved prefs, imported files and shared links. */
export function cleanSong(x: unknown): Song | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const s = x as Record<string, unknown>;
  const name = typeof s.name === 'string' ? s.name.trim().slice(0, SONG_NAME_MAX) : '';
  const bpm = Math.round(Number(s.bpm));
  const beatsPerBar = Math.round(Number(s.beatsPerBar));
  if (!name || !(bpm >= 30 && bpm <= 300) || !(beatsPerBar >= 1 && beatsPerBar <= 12)) return undefined;
  const subdivision = [1, 2, 3, 4].includes(Number(s.subdivision)) ? Number(s.subdivision) : 2;
  const saved = cleanAccents(s.accents) ?? [];
  const accents = Array.from({ length: beatsPerBar }, (_, i): Accent => saved[i] ?? (i ? 1 : 2));
  return { name, bpm, beatsPerBar, subdivision, accents };
}

export const cleanSongs = (list: unknown): Song[] =>
  Array.isArray(list) ? list.map(cleanSong).filter((s): s is Song => !!s).slice(0, MAX_SONGS) : [];

/** Same name and same settings: importing it again would only add a duplicate. */
export const sameSong = (a: Song, b: Song) =>
  a.name === b.name && a.bpm === b.bpm && a.beatsPerBar === b.beatsPerBar && a.subdivision === b.subdivision && a.accents.join('') === b.accents.join('');

// ---------- share link ----------
// Compact rows ([name, bpm, beats, subdivision, "2111"]) as base64url, so a setlist fits in a link.
export function encodeSetlist(songs: Song[]): string {
  const rows = songs.map((s) => [s.name, s.bpm, s.beatsPerBar, s.subdivision, s.accents.join('')]);
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(rows))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeSetlist(text: string): Song[] {
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const rows: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (!Array.isArray(rows)) return [];
    return cleanSongs(
      rows.map((r) =>
        Array.isArray(r) ? { name: r[0], bpm: r[1], beatsPerBar: r[2], subdivision: r[3], accents: String(r[4] ?? '').split('').map(Number) } : undefined,
      ),
    );
  } catch {
    return [];
  }
}

// ---------- export file ----------
export const setlistFile = (songs: Song[]) => JSON.stringify({ app: 'ClickSync', type: 'setlist', version: 1, songs }, null, 2);

/** Songs from an exported file (or a plain array of songs). Throws on text that is not JSON. */
export function parseSetlistFile(text: string): Song[] {
  const data: unknown = JSON.parse(text);
  return cleanSongs(Array.isArray(data) ? data : (data as { songs?: unknown } | null)?.songs);
}
