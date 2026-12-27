import QRCode from 'qrcode';
import './style.css';
import './score.css';
import { Clock } from './clock';
import { changePoint, cleanAccents, nextTick, segmentAt, withSegment, type Accent, type Segment, type Settings, type Tick } from './grid';
import { Metronome, SOUNDS, SUB_SOUNDS, type Sound, type SubSound } from './metronome';
import { cleanSongs, decodeSetlist, encodeSetlist, MAX_SONGS, parseSetlistFile, sameSong, setlistFile, SONG_NAME_MAX, type Song } from './setlist';
import { hostRoom, joinRoom, type Path, type Transport } from './transport';

type Msg =
  | { t: 'ping'; c0: number }
  | { t: 'pong'; c0: number; h: number }
  | { t: 'state'; rev: number; segments: Segment[] }
  | { t: 'info'; name: string; rtt: number; spread: number; muted?: boolean }
  | { t: 'roster'; players: RosterEntry[] }
  | { t: 'push'; push: Push };

/**
 * Personal settings the host has sent to its listeners ("Override setting to listeners"). Each carries an id
 * (host time when sent); a listener applies each id once, so it can change the setting back after.
 */
type Pushed<T> = { v: T; id: number };
type Push = { accents?: Pushed<Accent[]>; subdivision?: Pushed<number>; sound?: Pushed<Sound>; subSound?: Pushed<SubSound> };

type Player = { name: string; rtt: number; spread: number; muted?: boolean; path?: Path };
/** Who is in the session, as the host tells each listener. */
type RosterEntry = { name: string; host?: boolean; you?: boolean; muted?: boolean };

const PATH_LABEL: Record<Path, string> = { direct: 'Direct', relay: 'Relay' };
const PATH_TITLE: Record<Path, string> = {
  direct: 'Connected straight between the devices (lowest delay).',
  relay: 'Going through the Cloudflare relay (TURN) because a direct connection was not possible. Works, but adds some delay and jitter.',
};

/** Fills a small pill showing how a connection is routed; empty while unknown. */
function setPathPill(el: HTMLElement, path: Path | undefined) {
  el.hidden = false;
  el.textContent = path ? PATH_LABEL[path] : 'Checking…';
  el.title = path ? PATH_TITLE[path] : '';
  el.dataset.path = path ?? 'unknown';
}
/** Focus view: big beats showing the accent pattern, or a classic metronome pendulum. */
type FocusStyle = 'pattern' | 'pendulum';
type Link = 'connecting' | 'notfound' | 'connected' | 'reconnecting' | 'live' | 'offline';

const LEAD_MS = { solo: 60, host: 400 }; // how far ahead changes take effect
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---------- preferences ----------
const prefs = {
  bpm: 120,
  beatsPerBar: 4,
  subdivision: 2,
  /** Personal, per beat: 2 = accent, 1 = normal, 0 = muted. */
  accents: [2, 1, 1, 1] as Accent[],
  /** Listener: apply settings the host sends with "Override setting to listeners". */
  hostChanges: true,
  /** 0–3 (0–300 %); above 1 is over-gain into the limiter. */
  volume: 1,
  sound: 'cowbell' as Sound,
  /** What plays between the beats: a softer beat sound, or a shaker/cabasa/tambourine layer. */
  subSound: 'shaker' as SubSound,
  /** 0–1: subdivision volume. */
  subLevel: 0.6,
  /** 0–1: how distinct accented beats (the 1) are. */
  accent: 0.5,
  /** Saved latency calibrations, one per pair of headphones. `reported` = browser-reported latency when calibrated. */
  profiles: [{ name: 'Wired / speaker', latency: 0 }] as { name: string; latency: number; reported?: number; calibrated?: boolean }[],
  profile: 0,
  flash: false,
  muted: false,
  name: '',
  theme: 'system' as 'system' | 'light' | 'dark',
  /** Visual style: the original look, or "score" (paper, ink and notation). */
  look: 'classic' as 'classic' | 'score',
  /** Focus view: big visual beat for playing, instead of the controls. */
  focus: false,
  focusStyle: 'pendulum' as FocusStyle,
  /** Setlist: saved songs, and the index of the one last picked (-1 for none). */
  songs: [] as Song[],
  song: -1,
};
try {
  Object.assign(prefs, JSON.parse(localStorage.getItem('clicksync') ?? '{}'));
} catch {}
// Saved prefs may come from an older version: keep them in range.
if (!SOUNDS.includes(prefs.sound)) prefs.sound = 'cowbell';
if (!SUB_SOUNDS.includes(prefs.subSound)) prefs.subSound = 'shaker';
prefs.subLevel = clamp(Number(prefs.subLevel ?? 0.6), 0, 1);
prefs.volume = clamp(Number(prefs.volume) || 0, 0, 3);
prefs.accent = clamp(Number(prefs.accent ?? 0.5), 0, 1);
prefs.subdivision = [1, 2, 3, 4].includes(Number(prefs.subdivision)) ? Number(prefs.subdivision) : 2;
prefs.accents = cleanAccents(prefs.accents) ?? [2, 1, 1, 1];
prefs.hostChanges = prefs.hostChanges !== false;
prefs.focus = prefs.focus === true;
if (prefs.focusStyle !== 'pattern') prefs.focusStyle = 'pendulum';
if (prefs.look !== 'score') prefs.look = 'classic';
prefs.songs = cleanSongs(prefs.songs);
prefs.song = Number.isInteger(prefs.song) && prefs.songs[prefs.song] ? prefs.song : -1;
// Profiles from before the "calibrated" flag: a non-zero offset means someone set it.
for (const p of prefs.profiles) p.calibrated ??= p.latency !== 0;
const save = () => {
  try {
    localStorage.setItem('clicksync', JSON.stringify(prefs));
  } catch {}
};

function applyTheme() {
  const root = document.documentElement;
  if (prefs.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = prefs.theme;
  if (prefs.look === 'score') root.dataset.look = 'score';
  else delete root.dataset.look;
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
}
applyTheme();
matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);

// ---------- state ----------
const clock = new Clock();
const metro = new Metronome(clock.now);
metro.setVolume(prefs.volume);
metro.setSound(prefs.sound);
metro.setSubSound(prefs.subSound);
metro.setSubLevel(prefs.subLevel);
metro.setAccentStrength(prefs.accent);
const profile = () => prefs.profiles[prefs.profile] ?? prefs.profiles[0];
metro.latencyMs = profile().latency;

let role: 'solo' | 'host' | 'listener' = 'solo';
let net: Transport<Msg> | undefined;
let code = '';
let link: Link = 'connecting';
let rev = 0;
let hostPath: Path | undefined; // how this listener reaches the host
let lastOk = 0; // when a listener was last connected (or started trying)
const STUCK_MS = 12000; // after this long without a connection, say so instead of "Connecting…"
const players = new Map<string, Player>();
let roster: RosterEntry[] = []; // listener: who is in the session
let locked = false;
let pushed: Push = {}; // host: the latest override of each kind, also sent to late joiners
let seenPush: Record<string, number> = {}; // listener: push ids already handled

const stoppedGrid = (): Segment[] => [
  { bpm: prefs.bpm, beatsPerBar: prefs.beatsPerBar, subdivision: 1, accents: prefs.accents, playing: false, start: 0 },
];
let segments = stoppedGrid();
const current = () => segments[segments.length - 1];

/** This device's accents for a bar of `n` beats: beats beyond the saved list are normal (the 1 accented). */
const myAccents = (n: number): Accent[] => Array.from({ length: n }, (_, i) => prefs.accents[i] ?? (i ? 1 : 2));

/**
 * Subdivision and accents are personal: the shared grid only fixes the beats, and each device fills
 * them with its own subdivision and accents. Every segment starts on a downbeat, so any subdivision
 * lines up with it.
 */
const localGrid = () => segments.map((s) => ({ ...s, subdivision: prefs.subdivision, accents: myAccents(s.beatsPerBar) }));
const playGrid = () => metro.setSegments(localGrid());

function setSubdivision(sub: number) {
  prefs.subdivision = sub;
  save();
  playGrid();
  render();
}

function setAccents(accents: Accent[]) {
  prefs.accents = accents;
  save();
  playGrid();
  render();
}

function setSound(s: Sound) {
  prefs.sound = s;
  metro.setSound(s);
  save();
  if (settings.open) renderSettings();
}

function setSubSound(s: SubSound) {
  prefs.subSound = s;
  metro.setSubSound(s);
  save();
  if (settings.open) renderSettings();
}

// ---------- controlling the grid (solo / host) ----------
function change(patch: Partial<Settings> & { playing?: boolean }) {
  if (role === 'listener') return;
  const cur = current();
  const next: Segment = { ...cur, ...patch };
  if (patch.beatsPerBar) prefs.accents = myAccents(patch.beatsPerBar);
  // Every device plays its own accents; the host's are in the grid only for older versions of the app.
  next.accents = myAccents(next.beatsPerBar);
  const now = clock.now();
  const t = now + LEAD_MS[role];
  next.start = cur.playing && next.playing ? changePoint(segments, t) : t;
  segments = withSegment(segments, next, now);
  rev++;
  playGrid();
  net?.send({ t: 'state', rev, segments });

  const { bpm, beatsPerBar } = next;
  Object.assign(prefs, { bpm, beatsPerBar });
  save();
  render();
}

const setBpm = (bpm: number) => change({ bpm: clamp(Math.round(bpm), 30, 300) });

// ---------- hosting ----------
function newCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}

function startHost(roomCode = newCode(), reclaimTries = 0) {
  role = 'host';
  code = roomCode;
  link = 'connecting';
  players.clear();
  const room = hostRoom<Msg>(roomCode, {
    onReady() {
      link = 'live';
      sessionStorage.setItem('hostCode', roomCode);
      render();
    },
    onJoin(id) {
      players.set(id, { name: '', rtt: 0, spread: 0 });
      room.send({ t: 'state', rev, segments }, id);
      sendPush(id);
      sendRoster(true);
      render();
    },
    onLeave(id) {
      players.delete(id);
      sendRoster();
      render();
    },
    onMessage(m, from) {
      if (m.t === 'ping') room.send(clock.pong(m.c0), from);
      if (m.t === 'info') {
        players.set(from, { ...players.get(from), name: String(m.name).slice(0, 20), rtt: m.rtt, spread: m.spread, muted: !!m.muted });
        sendRoster();
        render();
      }
    },
    onPath(id, path) {
      const p = players.get(id);
      if (!p) return;
      p.path = path;
      render();
    },
    onError(type) {
      if (net !== room) return;
      if (type === 'unavailable-id') {
        // After a reload our old code may still be registered for a few seconds.
        room.close();
        if (reclaimTries < 5) setTimeout(() => net === room && startHost(roomCode, reclaimTries + 1), 2000);
        else startHost();
        return;
      }
      link = 'offline';
      render();
    },
  });
  net = room;
  render();
  showQr();
}

async function showQr() {
  $('qr').innerHTML = await QRCode.toString(shareUrl(), { type: 'svg', margin: 0, color: { dark: '#000', light: '#fff' } });
}

const shareUrl = () => `${location.origin}${location.pathname}#/join/${code}`;

/** Host: tells every listener who is in the session (each gets its own copy with "you" marked). */
let rosterKey = '';
function sendRoster(force = false) {
  if (role !== 'host' || !net) return;
  const list = [...players].map(([id, p]) => ({ id, name: p.name, muted: p.muted }));
  const key = JSON.stringify([prefs.name, prefs.muted, list]);
  if (!force && key === rosterKey) return;
  rosterKey = key;
  for (const { id } of list) {
    const entries: RosterEntry[] = [
      { name: prefs.name, host: true, muted: prefs.muted },
      ...list.map((p) => ({ name: p.name, muted: p.muted, you: p.id === id })),
    ];
    net.send({ t: 'roster', players: entries }, id);
  }
}

// ---------- host: "Override setting to listeners" ----------
const SUB_NAMES: Record<number, string> = { 1: 'quarter notes', 2: 'eighth notes', 3: 'triplets', 4: 'sixteenth notes' };
const SOUND_NAMES: Record<Sound, string> = { sharp: 'Sharp', beep: 'Beep', wood: 'Wood', tick: 'Tick', cowbell: 'Cowbell', clave: 'Clave' };
const SUB_SOUND_NAMES: Record<SubSound, string> = { same: 'Same', shaker: 'Shaker', cabasa: 'Cabasa', tambourine: 'Tambourine' };

/** Sends the latest pushes (to one listener, or everyone). Ids make repeats harmless. */
function sendPush(to?: string) {
  if (role === 'host' && Object.keys(pushed).length) net?.send({ t: 'push', push: pushed }, to);
}

let lastPushId = 0;
/** Host: overrides a setting on every listener (each can change it back afterwards). The host's own settings stay as they are. */
function pushToListeners<K extends keyof Push>(key: K, v: NonNullable<Push[K]>['v'], what: string) {
  if (role !== 'host') return;
  lastPushId = Math.max(Date.now(), lastPushId + 1);
  pushed = { ...pushed, [key]: { v, id: lastPushId } };
  sendPush();
  const n = players.size;
  showToast(n ? `${what} sent to ${n} listener${n === 1 ? '' : 's'}` : `${what} will be sent to listeners when they join`);
}

// ---------- listening ----------
function startListener(roomCode: string) {
  metro.unlock();
  role = 'listener';
  code = roomCode;
  link = 'connecting';
  rev = -1;
  lastOk = Date.now();
  hostPath = undefined;
  seenPush = {};
  clock.reset();
  segments = stoppedGrid();
  playGrid();
  const room = joinRoom<Msg>(roomCode, {
    onJoin() {
      link = 'connected';
      lastOk = Date.now();
      rev = -1;
      burstPing();
      render();
    },
    onLeave() {
      link = 'reconnecting';
      hostPath = undefined;
      render();
    },
    onPath(_id, path) {
      hostPath = path;
      render();
    },
    onMessage(m) {
      if (m.t === 'pong') {
        clock.onPong(m.c0, m.h);
        sendInfo();
      }
      if (m.t === 'state' && m.rev > rev) {
        rev = m.rev;
        segments = m.segments;
      }
      if (m.t === 'roster' && Array.isArray(m.players)) roster = m.players.slice(0, 50);
      if (m.t === 'push' && m.push && typeof m.push === 'object') applyPush(m.push);
      if (clock.synced) playGrid();
      render();
    },
    onError(type) {
      if (type === 'peer-unavailable' && link !== 'reconnecting') link = 'notfound';
      render();
    },
  });
  net = room;
  render();
}

/**
 * Listener: takes over settings the host pushed, each one once. The listener can change them back
 * afterwards. With "Enable host setting changes" off, pushes are noted but not applied, so turning
 * it on later only affects new pushes.
 */
function applyPush(p: Push) {
  const changed: string[] = [];
  const take = <K extends keyof Push>(key: K, valid: (v: unknown) => boolean, apply: (v: NonNullable<Push[K]>['v']) => void, what: string) => {
    const item = p[key];
    if (!item || typeof item.id !== 'number' || item.id <= (seenPush[key] ?? 0) || !valid(item.v)) return;
    seenPush[key] = item.id;
    if (!prefs.hostChanges) return;
    apply(item.v as NonNullable<Push[K]>['v']);
    changed.push(what);
  };
  take('accents', (v) => !!cleanAccents(v), (v) => setAccents(v), 'accents');
  take('subdivision', (v) => [1, 2, 3, 4].includes(v as number), (v) => setSubdivision(v), `subdivision to ${SUB_NAMES[p.subdivision?.v ?? 0]}`);
  take('sound', (v) => SOUNDS.includes(v as Sound), (v) => setSound(v), `sound to ${SOUND_NAMES[p.sound?.v as Sound]}`);
  take('subSound', (v) => SUB_SOUNDS.includes(v as SubSound), (v) => setSubSound(v), `subdivision sound to ${SUB_SOUND_NAMES[p.subSound?.v as SubSound]}`);
  if (!changed.length) return;
  // One change reads as a sentence; several (e.g. on joining) are just listed.
  const list = changed.length === 1 ? changed : changed.map((c) => c.split(' to ')[0]);
  const text = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0];
  showToast(`The host changed your ${text}`);
}

/** Tells the host who we are and how we are doing. Sent after every sync and whenever name or mute changes. */
function sendInfo() {
  if (role !== 'listener' || !clock.synced) return;
  net?.send({ t: 'info', name: prefs.name, rtt: Math.round(clock.rtt), spread: Math.round(clock.spread), muted: prefs.muted });
}

function burstPing() {
  for (let i = 0; i < 10; i++) setTimeout(() => net?.send(clock.ping()), i * 60);
}

function leave() {
  net?.close();
  net = undefined;
  sessionStorage.removeItem('hostCode');
  history.replaceState(null, '', location.pathname);
  roster = [];
  pushed = {};
  closeTip();
  if (role === 'listener') {
    clock.reset();
    segments = stoppedGrid();
    playGrid();
    rev = 0;
  }
  role = 'solo';
  players.clear();
  render();
}

// Listeners re-sync every 2 s; the host re-sends the grid as a heartbeat.
setInterval(() => {
  if (role === 'listener') {
    net?.send(clock.ping());
    renderStatus(); // lets the "can't reach the host" hint appear without another event
  }
  if (role === 'host') {
    net?.send({ t: 'state', rev, segments });
    sendPush();
    sendRoster(true); // heartbeat: a listener that missed an update catches up
  }
  checkLatencyDrift();
}, 2000);

// ---------- rendering ----------
const beatsEl = $('beats');

function render() {
  const s = current();
  const readonly = role === 'listener';
  $('bpm').textContent = String(s.bpm);
  $<HTMLInputElement>('bpmRange').value = String(s.bpm);
  $('beatsPerBar').textContent = String(s.beatsPerBar);
  document.querySelectorAll<HTMLElement>('[data-sub]').forEach((b) => {
    b.setAttribute('aria-pressed', String(Number(b.dataset.sub) === prefs.subdivision));
  });
  const play = $('play');
  play.textContent = s.playing ? 'Stop' : 'Start';
  play.classList.toggle('playing', s.playing);

  if (beatsEl.children.length !== s.beatsPerBar) {
    beatsEl.replaceChildren(
      ...Array.from({ length: s.beatsPerBar }, (_, i) => {
        const b = document.createElement('button');
        b.className = 'beat';
        b.dataset.i = String(i);
        b.setAttribute('aria-label', `Beat ${i + 1}`);
        return b;
      }),
    );
  }
  beatsEl.dataset.meter = String(s.beatsPerBar);
  const accents = myAccents(s.beatsPerBar);
  [...beatsEl.children].forEach((b, i) => {
    const el = b as HTMLElement;
    el.dataset.accent = String(accents[i]);
    el.setAttribute('aria-label', `Beat ${i + 1}: ${['muted', 'normal', 'accent'][accents[i]]}`);
    if (!s.playing) el.classList.remove('now');
  });

  $('metro').classList.toggle('readonly', readonly);
  $('listenBanner').hidden = $('listenState').hidden = !readonly;
  $('actions').hidden = readonly;
  if (readonly) {
    const waiting = link !== 'connected' || !clock.synced;
    $('listenText').textContent = waiting ? 'Connecting to the host…' : s.playing ? 'Host is playing' : 'Waiting for the host to start';
    $('listenDot').dataset.tone = waiting ? 'ok' : s.playing ? 'good' : 'ok';
  }
  $('mutedBadge').hidden = !prefs.muted;
  if (readonly && document.activeElement !== listenName) listenName.value = prefs.name;
  document.querySelectorAll<HTMLButtonElement | HTMLInputElement>('.host-control').forEach((el) => (el.disabled = readonly));
  document.querySelectorAll<HTMLElement>('[data-view]').forEach((v) => (v.hidden = v.dataset.view !== role));
  document.querySelectorAll<HTMLElement>('[data-host-only]').forEach((v) => (v.hidden = role !== 'host'));
  $('hostChangesField').hidden = role === 'host';
  if (role !== 'host') closeTip();
  $('hostCode').textContent = $('listenCode').textContent = code;
  if (readonly) {
    const pill = $('listenPath');
    if (link === 'connected') setPathPill(pill, hostPath);
    else pill.hidden = true;
  }

  if (role === 'host' && document.activeElement !== hostName) hostName.value = prefs.name;
  if (readonly) renderRoster();

  // Audio stays "on" (with an inaudible keep-alive) for the whole session, not just while playing.
  metro.setActive(role !== 'solo' || s.playing);
  renderAudioHealth();
  renderCalibWarn();
  renderLock();
  renderFocus();
  renderStatus();
  renderMediaSession();
  if (role === 'host') renderPlayers();
  renderSetlist();
  updateWakeLock();
}

// What the iOS lock screen / Control Center "Now Playing" widget shows. Without metadata it shows an empty icon.
let mediaSessionKey = '';
function renderMediaSession() {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  // Audio released after a long idle: take our card off the lock screen too.
  const asleep = metro.audioHealth === 'asleep';
  try {
    navigator.mediaSession.playbackState = asleep ? 'none' : 'playing';
  } catch {}
  if (asleep) {
    if (mediaSessionKey !== 'asleep') navigator.mediaSession.metadata = null;
    mediaSessionKey = 'asleep';
    return;
  }
  const s = current();
  const state = role === 'listener' ? (s.playing ? 'Listening' : 'Waiting for the host') : s.playing ? 'Playing' : 'Stopped';
  const artist = `${s.bpm} BPM · ${state}`;
  const album = role === 'solo' ? 'ClickSync' : `Session ${code}`;
  const key = `${artist}|${album}`;
  if (key === mediaSessionKey) return; // render() runs often; don't rebuild (and refetch artwork) every time
  mediaSessionKey = key;
  const icon = (file: string) => new URL(file, document.baseURI).href; // artwork needs absolute URLs
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'ClickSync',
      artist,
      album,
      artwork: [
        { src: icon('./icon-192.png'), sizes: '192x192', type: 'image/png' },
        { src: icon('./icon-512.png'), sizes: '512x512', type: 'image/png' },
      ],
    });
  } catch {}
}

function renderAudioHealth() {
  const health = metro.audioHealth;
  // Released after a long idle: only worth a prompt once the click is actually playing.
  const asleep = health === 'asleep' && current().playing;
  const blocked = health === 'blocked' || asleep;
  const [title, hint, lock] = asleep
    ? ['Sound is off', 'Tap here to turn it on.', 'Sound is off. Tap anywhere to turn it on.']
    : ['Sound is paused by your phone', 'Tap here to turn it back on.', 'Sound is paused by your phone. Tap anywhere to turn it back on.'];
  $('audioBanner').querySelector('strong')!.textContent = title;
  $('audioBanner').querySelector('span')!.textContent = hint;
  $('lockAudio').textContent = lock;
  $('audioBanner').hidden = !blocked;
  $('lockAudio').hidden = !blocked;
  $('focusAudio').hidden = !blocked;
}

function renderRoster() {
  const list = $('roster');
  $('rosterCount').textContent = roster.length ? ` (${roster.length})` : '';
  if (!roster.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = link === 'connected' ? 'Loading…' : 'Not connected';
    list.replaceChildren(li);
    return;
  }
  list.replaceChildren(
    ...roster.map((p) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = String(p.name || (p.host ? 'Host' : 'Listener')).slice(0, 20);
      if (p.you) {
        const you = document.createElement('span');
        you.className = 'you';
        you.textContent = ' (you)';
        name.append(you);
      }
      li.append(name);
      const badge = (text: string, cls = '') => {
        const b = document.createElement('span');
        b.className = `badge ${cls}`;
        b.textContent = text;
        li.append(b);
      };
      if (p.host && p.name) badge('Host', 'host'); // a nameless host is already shown as "Host"
      if (p.muted) badge('Muted');
      return li;
    }),
  );
}

function renderStatus() {
  const el = $('status');
  let text = '';
  let tone = 'ok';
  if (role === 'host') {
    text = link === 'live' ? `Hosting · ${players.size}` : link === 'offline' ? 'Offline – retrying' : 'Starting…';
    tone = link === 'live' ? 'good' : 'ok';
  } else if (role === 'listener') {
    const map: Record<string, [string, string]> = {
      connecting: ['Connecting…', 'ok'],
      notfound: ['Host not found – retrying', 'bad'],
      reconnecting: ['Reconnecting…', 'bad'],
      connected: clock.synced ? ['Synced', 'good'] : ['Syncing…', 'ok'],
    };
    [text, tone] = map[link] ?? ['', 'ok'];
    if ((link === 'connecting' || link === 'reconnecting') && Date.now() - lastOk > STUCK_MS) {
      [text, tone] = ["Can't reach the host – retrying", 'bad'];
    }
  }
  el.hidden = !text;
  el.textContent = text;
  el.dataset.tone = tone;
}

function renderPlayers() {
  $('playerCount').textContent = players.size ? `(${players.size})` : '';
  const list = $('players');
  if (!players.size) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Waiting for listeners to join…';
    list.replaceChildren(li);
    return;
  }
  list.replaceChildren(
    ...[...players.values()].map((p) => {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      const name = document.createElement('span');
      const pill = document.createElement('span');
      const meta = document.createElement('span');
      const synced = p.rtt > 0;
      pill.className = 'path';
      setPathPill(pill, p.path);
      dot.className = 'dot';
      dot.dataset.tone = !synced ? 'ok' : p.spread <= 3 ? 'good' : p.spread <= 10 ? 'ok' : 'bad';
      name.className = 'name';
      name.textContent = p.name || 'Listener';
      meta.className = 'meta';
      meta.textContent = synced ? `${p.rtt} ms · ±${p.spread} ms` : 'Syncing…';
      li.append(dot, name);
      if (p.muted) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = 'Muted';
        badge.title = 'This listener has muted their click.';
        li.append(badge);
      }
      li.append(pill, meta);
      return li;
    }),
  );
}

metro.onTick = (t) => {
  if (prefs.focus) focusTick(t);
  if (t.sub) return;
  if (locked) {
    const el = $('lockBeat');
    el.textContent = String(t.beat + 1);
    el.classList.toggle('accent', t.accent === 2);
    el.classList.remove('on');
    void el.offsetWidth; // restart the pulse animation
    el.classList.add('on');
  }
  [...beatsEl.children].forEach((b, i) => b.classList.toggle('now', i === t.beat));
  if (prefs.flash && t.accent) {
    // Scale with the tempo: under half a beat so flashes never run together, but long enough
    // to catch while playing (about 225 ms at 120 BPM, 180–450 ms overall).
    const beatMs = 60000 / segmentAt(segments, t.time).bpm;
    const peak = t.accent === 2 ? 0.9 : 0.45;
    $('flash').animate([{ opacity: peak }, { opacity: peak, offset: 0.2 }, { opacity: 0 }], {
      duration: clamp(beatMs * 0.45, 180, 450),
      easing: 'ease-out',
    });
  }
};

// ---------- audio health ----------
metro.onHealth = () => {
  renderAudioHealth();
  renderMediaSession();
};
$('audioBanner').addEventListener('click', () => metro.unlock());
$('focusAudio').addEventListener('click', () => metro.unlock());
// Any tap or key press counts as a user gesture, which is what the browser needs to restart audio.
for (const type of ['pointerup', 'touchend', 'keydown'] as const) {
  document.addEventListener(type, () => metro.heal(), { capture: true, passive: true });
}

// ---------- pocket lock ----------
// A black screen that swallows all touches until you slide the knob all the way across. The
// screen stays on (wake lock), so the click keeps going in a pocket without anything changing.
const lockScreen = $('lockScreen');
const knob = $('unlockKnob');
function setLocked(on: boolean) {
  locked = on;
  if (on) {
    metro.unlock();
    for (const d of [settings, calibDialog, joinDialog, installDialog, keysDialog]) if (d.open) d.close();
    $('lockBeat').textContent = '–';
    $('lockBeat').className = 'lock-beat';
  }
  lockScreen.hidden = !on;
  document.documentElement.classList.toggle('locked', on);
  // Nothing behind the lock can be focused or clicked, not even with a keyboard.
  document.querySelectorAll<HTMLElement>('body > header, body > main, body > .focus').forEach((el) => (el.inert = on));
  knob.style.transform = '';
  if (on) knob.focus();
  render();
}

function renderLock() {
  if (!locked) return;
  const s = current();
  $('lockBpm').textContent = String(s.bpm);
  $('lockStatus').textContent = s.playing ? 'Playing' : role === 'listener' ? 'Waiting for the host' : 'Stopped';
  if (!s.playing) $('lockBeat').textContent = '–';
}

$('lock').addEventListener('click', () => setLocked(true));
let drag: { x0: number; max: number } | undefined;
knob.addEventListener('pointerdown', (e) => {
  try {
    knob.setPointerCapture(e.pointerId);
  } catch {}
  knob.classList.remove('back');
  drag = { x0: e.clientX, max: $('unlockTrack').clientWidth - knob.offsetWidth - 8 };
});
knob.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const x = clamp(e.clientX - drag.x0, 0, drag.max);
  knob.style.transform = `translateX(${x}px)`;
  if (x >= drag.max * 0.95) {
    drag = undefined;
    setLocked(false);
  }
});
const release = () => {
  if (!drag) return;
  drag = undefined;
  knob.classList.add('back');
  knob.style.transform = '';
};
knob.addEventListener('pointerup', release);
knob.addEventListener('pointercancel', release);
knob.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && setLocked(false));
lockScreen.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- focus view ----------
// For following the beat while playing: the beat as big as the screen allows, either as the accent
// pattern (one big circle per beat, accents larger and coloured, the subdivision as small dots) or
// as a classic metronome pendulum. The header stays, so mute, lock and settings still work.
const focusEl = $('focus');
const focusStage = $('focusStage');
const focusBeats = $('focusBeats');
const focusBtn = $('focusToggle');
const pendRod = document.querySelector<SVGGElement>('#pendRod')!;
const pendMarks = document.querySelectorAll<SVGCircleElement>('.pend-mark');
let focusFullscreen = false; // we made the page full screen, so we undo it when leaving focus

function setFocus(on: boolean) {
  prefs.focus = on;
  save();
  // Phones: hide the browser's bars too where that is possible (Android; iPhone Safari can't).
  try {
    if (on && !document.fullscreenElement && matchMedia('(pointer: coarse)').matches) {
      document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })?.then(() => (focusFullscreen = true), () => {});
    } else if (!on && focusFullscreen && document.fullscreenElement) {
      document.exitFullscreen?.()?.catch(() => {});
    }
  } catch {}
  if (!on) focusFullscreen = false;
  render();
  scrollTo(0, 0);
}
focusBtn.addEventListener('click', () => setFocus(!prefs.focus));

document.querySelectorAll<HTMLElement>('[data-focus-style]').forEach((b) =>
  b.addEventListener('click', () => {
    prefs.focusStyle = b.dataset.focusStyle as FocusStyle;
    save();
    render();
  }),
);
$('focusPlay').addEventListener('click', () => $('play').click());

let focusKey = '';
function renderFocus() {
  const on = prefs.focus;
  focusEl.hidden = !on;
  document.querySelector('main')!.hidden = on;
  document.documentElement.classList.toggle('focus-mode', on);
  focusBtn.setAttribute('aria-pressed', String(on));
  focusBtn.setAttribute('aria-label', on ? 'Leave focus view' : 'Focus view');
  focusBtn.title = on ? 'Leave focus view (F)' : 'Focus view (F)';
  runPendulum(on && prefs.focusStyle === 'pendulum');
  if (!on) return;

  const s = current();
  const n = s.beatsPerBar;
  const sub = prefs.subdivision;
  const key = `${n}|${sub}|${prefs.focusStyle}`;
  if (key !== focusKey) {
    focusKey = key;
    focusEl.dataset.style = prefs.focusStyle;
    focusBeats.replaceChildren(
      ...Array.from({ length: n }, (_, i) => {
        const cell = document.createElement('div');
        cell.className = 'fbeat';
        const dot = document.createElement('div');
        dot.className = 'fbeat-dot';
        const num = document.createElement('span');
        num.className = 'fbeat-num';
        num.textContent = String(i + 1);
        dot.append(num);
        if (sub > 1) {
          const subs = document.createElement('span');
          subs.className = 'fbeat-subs';
          subs.append(...Array.from({ length: sub }, () => document.createElement('i')));
          dot.append(subs);
        }
        cell.append(dot);
        return cell;
      }),
    );
    layoutFocus();
  }
  const accents = myAccents(n);
  [...focusBeats.children].forEach((c, i) => {
    const el = c as HTMLElement;
    el.dataset.accent = String(accents[i]);
    if (!s.playing) el.classList.remove('now');
  });
  if (!s.playing) focusBeats.querySelector('.fbeat-subs i.on')?.classList.remove('on');
  document.querySelectorAll<HTMLElement>('[data-focus-style]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.focusStyle === prefs.focusStyle));
  });
  $('focusBpm').textContent = String(s.bpm);
  const listening = role === 'listener';
  const play = $('focusPlay');
  play.hidden = listening;
  play.textContent = s.playing ? 'Stop' : 'Start';
  play.classList.toggle('playing', s.playing);
  const state = $('focusState');
  state.hidden = !listening;
  if (listening) state.textContent = $('listenText').textContent;
}

/** Sizes the beats to fill the screen: the grid of rows and columns that gives the biggest circles. */
function layoutFocus() {
  if (focusEl.hidden) return;
  const n = focusBeats.children.length;
  const { width: W, height: H } = focusStage.getBoundingClientRect();
  if (!n || !W || !H) return;
  let d = 0;
  let cols = n;
  let gap = 8;
  if (prefs.focusStyle === 'pendulum') {
    // One row above the pendulum: the pattern stays visible, the pendulum gets the rest.
    d = Math.min((W - (n - 1) * gap) / n, 72, H * 0.16);
  } else {
    gap = Math.round(clamp(Math.min(W, H) * 0.03, 8, 20));
    for (let c = 1; c <= n; c++) {
      const rows = Math.ceil(n / c);
      const size = Math.min((W - (c - 1) * gap) / c, (H - (rows - 1) * gap) / rows);
      if (size > d) [d, cols] = [size, c];
    }
  }
  d = Math.floor(d);
  focusBeats.style.setProperty('--d', `${d}px`);
  focusBeats.style.setProperty('--gap', `${gap}px`);
  focusBeats.style.width = `${cols * d + (cols - 1) * gap}px`;
}
new ResizeObserver(layoutFocus).observe(focusStage);

function focusTick(t: Tick) {
  const cell = focusBeats.children[t.beat] as HTMLElement | undefined;
  if (!cell) return;
  focusBeats.querySelector('.fbeat-subs i.on')?.classList.remove('on');
  cell.querySelectorAll('.fbeat-subs i')[t.sub]?.classList.add('on');
  if (t.sub) return;
  for (const c of focusBeats.children) c.classList.toggle('now', c === cell);
  cell.firstElementChild?.animate([{ transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 180, easing: 'ease-out' });
}

// The pendulum is at one end of its swing on every beat (like a conductor's beat, the turn is the
// click) and swings across in between. It is drawn from the shared grid each frame, so it lines up
// with the click and with everyone else's screen.
const SWING_DEG = 22; // matches the ends of the track in index.html
let pendFrame = 0;
/** The segment being drawn, the side the stick is on for its first beat, and the last beat drawn. */
let pend = { start: NaN, side0: -1, k: -1, side: 0 };

function runPendulum(on: boolean) {
  if (on && !pendFrame) pendFrame = requestAnimationFrame(pendulumFrame);
  if (!on && pendFrame) {
    cancelAnimationFrame(pendFrame);
    pendFrame = 0;
  }
}

function pendulumFrame() {
  pendFrame = requestAnimationFrame(pendulumFrame);
  const now = clock.now();
  const seg = segmentAt(segments, now);
  let angle = 0;
  if (seg.playing && now >= seg.start) {
    const beatMs = 60000 / seg.bpm;
    const phase = (now - seg.start) / beatMs;
    const k = Math.floor(phase);
    // A tempo change starts a new segment on the next beat: keep swinging from the side we are on.
    if (seg.start !== pend.start) pend = { start: seg.start, side0: pend.k >= 0 ? -pend.side || -1 : -1, k: -1, side: 0 };
    const side = k % 2 ? -pend.side0 : pend.side0;
    if (k !== pend.k) {
      pend.k = k;
      pend.side = side;
      const accent = myAccents(seg.beatsPerBar)[k % seg.beatsPerBar];
      pendRod.dataset.accent = String(accent);
      const mark = [...pendMarks].find((m) => m.dataset.side === String(side));
      if (mark && accent) {
        mark.dataset.accent = String(accent);
        mark.animate([{ opacity: 1, transform: 'scale(1.7)' }, { opacity: 0.3, transform: 'scale(1)' }], {
          duration: Math.min(450, beatMs * 0.8),
          easing: 'ease-out',
        });
      }
    }
    angle = side * SWING_DEG * Math.cos(Math.PI * (phase - k));
  } else {
    pend = { start: NaN, side0: -1, k: -1, side: 0 };
    delete pendRod.dataset.accent;
  }
  pendRod.setAttribute('transform', `rotate(${angle.toFixed(2)} 0 275)`);
}

// ---------- wake lock ----------
let wakeLock: Promise<WakeLockSentinel | undefined> | undefined;
function updateWakeLock() {
  const want = (role !== 'solo' || current().playing || locked || prefs.focus) && document.visibilityState === 'visible';
  if (want && !wakeLock) {
    wakeLock = navigator.wakeLock?.request('screen').catch(() => undefined);
    wakeLock?.then((l) => l?.addEventListener('release', () => (wakeLock = undefined)));
    if (!wakeLock) wakeLock = Promise.resolve(undefined);
  } else if (!want && wakeLock) {
    wakeLock.then((l) => l?.release());
    wakeLock = undefined;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  metro.resume();
  if (role === 'listener') burstPing();
  render();
});

// ---------- controls ----------
$('play').addEventListener('click', () => {
  metro.unlock();
  change({ playing: !current().playing });
});

document.querySelectorAll<HTMLElement>('[data-bpm]').forEach((b) =>
  b.addEventListener('click', () => setBpm(current().bpm + Number(b.dataset.bpm))),
);
$<HTMLInputElement>('bpmRange').addEventListener('input', (e) => setBpm(Number((e.target as HTMLInputElement).value)));

document.querySelectorAll<HTMLElement>('[data-beats]').forEach((b) =>
  b.addEventListener('click', () => change({ beatsPerBar: clamp(current().beatsPerBar + Number(b.dataset.beats), 1, 12) })),
);
document.querySelectorAll<HTMLElement>('[data-sub]').forEach((b) =>
  b.addEventListener('click', () => setSubdivision(Number(b.dataset.sub))),
);

// Beat dots: everyone sets their own accents, cycling accent → normal → muted.
/** This device's accents with beat `i` moved one step along the cycle. */
function cycledAccents(i: number): Accent[] {
  const accents = myAccents(current().beatsPerBar);
  accents[i] = ((accents[i] + 2) % 3) as Accent;
  return accents;
}
beatsEl.addEventListener('click', (e) => {
  const i = Number((e.target as HTMLElement).closest<HTMLElement>('.beat')?.dataset.i);
  if (Number.isNaN(i)) return;
  setAccents(cycledAccents(i));
});

let taps: number[] = [];
/** Tap tempo: the average of the last few taps, starting over after a 2 s pause. */
function tap(time: number) {
  if (taps.length && time - taps[taps.length - 1] > 2000) taps = [];
  taps = [...taps, time].slice(-5);
  if (taps.length > 1) setBpm(60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1)));
}
$('tap').addEventListener('pointerdown', (e) => tap(e.timeStamp));

// ---------- setlist ----------
// Songs saved on this device (solo or host). Picking one changes tempo and beats per bar through
// the normal grid, so while playing it switches on a coming downbeat. Its subdivision and accents
// are personal, so they only change on this device.
const songList = $('songs');
let editingSetlist = false;
let namingSong = false; // the inline "Song name" form is open
let confirmDelete = -1; // song whose delete button was pressed once and now asks to be pressed again

/** The current settings as a song (without a name). */
const songNow = (): Song => {
  const s = current();
  return { name: '', bpm: s.bpm, beatsPerBar: s.beatsPerBar, subdivision: prefs.subdivision, accents: myAccents(s.beatsPerBar) };
};
const matchesNow = (s: Song) => sameSong(s, { ...songNow(), name: s.name });

function loadSong(i: number) {
  const s = prefs.songs[i];
  if (!s || role === 'listener') return;
  prefs.song = i;
  prefs.accents = [...s.accents];
  prefs.subdivision = s.subdivision;
  change({ bpm: s.bpm, beatsPerBar: s.beatsPerBar }); // saves and renders
}

/** Next (+1) or previous (-1) song; with none picked yet, the first or last. */
function stepSong(d: 1 | -1) {
  const n = prefs.songs.length;
  if (!n) return;
  loadSong(prefs.song < 0 ? (d > 0 ? 0 : n - 1) : clamp(prefs.song + d, 0, n - 1));
}

function saveSongs() {
  save();
  renderSetlist();
}

// The setlist as it was before the last import, kept on this device so it can be brought back.
const BACKUP_KEY = 'clicksync-setlist-backup';
function readBackup(): Song[] {
  try {
    return cleanSongs(JSON.parse(localStorage.getItem(BACKUP_KEY) ?? '[]'));
  } catch {
    return [];
  }
}
function writeBackup(songs: Song[]) {
  try {
    if (songs.length) localStorage.setItem(BACKUP_KEY, JSON.stringify(songs));
    else localStorage.removeItem(BACKUP_KEY);
  } catch {}
}

/** Makes the setlist exactly these songs, in this order. Returns the songs that were replaced. */
function setSetlist(songs: Song[]): Song[] {
  const before = prefs.songs;
  const loaded = before[prefs.song]?.name;
  prefs.songs = songs.slice(0, MAX_SONGS);
  prefs.song = loaded ? prefs.songs.findIndex((s) => s.name === loaded) : -1;
  confirmDelete = -1;
  saveSongs();
  return before;
}

/** Importing a file or opening a link makes the setlist exactly the imported songs, in their order. */
function replaceSetlist(songs: Song[]) {
  if (!songs.length) return showToast('No songs found');
  const before = setSetlist(songs);
  // Importing the same list again must not push the real previous list out of the backup.
  if (before.length && JSON.stringify(before) !== JSON.stringify(prefs.songs)) writeBackup(before);
  showToast(`Setlist replaced with ${prefs.songs.length} song${prefs.songs.length === 1 ? '' : 's'}`);
}

function restoreSetlist() {
  const backup = readBackup();
  if (!backup.length) return;
  writeBackup(setSetlist(backup));
  showToast(`Restored ${prefs.songs.length} song${prefs.songs.length === 1 ? '' : 's'}`);
}

let setlistKey = '';
function renderSetlist() {
  $('setlist').hidden = role === 'listener';
  if (role === 'listener') return;
  const active = prefs.songs[prefs.song];
  const changed = !!active && !matchesNow(active);
  // render() runs often: only rebuild the list when something in it changed.
  const key = JSON.stringify([prefs.songs, prefs.song, changed, editingSetlist, namingSong, confirmDelete]);
  if (key === setlistKey) return;
  setlistKey = key;

  const editBtn = $('setlistEdit');
  editBtn.textContent = editingSetlist ? 'Done' : 'Edit';
  editBtn.setAttribute('aria-pressed', String(editingSetlist));
  $('setlistTools').hidden = !editingSetlist;
  $('restoreSetlist').hidden = !editingSetlist || !readBackup().length;
  $('saveSong').hidden = editingSetlist || namingSong;
  $('songForm').hidden = editingSetlist || !namingSong;
  $<HTMLButtonElement>('saveSong').disabled = prefs.songs.length >= MAX_SONGS;
  $<HTMLButtonElement>('shareSetlist').disabled = $<HTMLButtonElement>('exportSetlist').disabled = !prefs.songs.length;

  const button = (cls: string, act: string, i: number, label: string, text: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.dataset.act = act;
    b.dataset.i = String(i);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.textContent = text;
    return b;
  };
  songList.replaceChildren(
    ...prefs.songs.map((s, i) => {
      const li = document.createElement('li');
      li.className = 'song';
      if (editingSetlist) {
        const input = document.createElement('input');
        input.className = 'song-rename';
        input.value = s.name;
        input.maxLength = SONG_NAME_MAX;
        input.dataset.i = String(i);
        input.setAttribute('aria-label', `Name of song ${i + 1}`);
        const up = button('song-icon', 'up', i, `Move "${s.name}" up`, '↑');
        const down = button('song-icon', 'down', i, `Move "${s.name}" down`, '↓');
        up.disabled = i === 0;
        down.disabled = i === prefs.songs.length - 1;
        // Delete takes two presses: the first turns the button into "Delete".
        const asking = confirmDelete === i;
        const del = button(asking ? 'song-icon confirm' : 'song-icon', 'delete', i, asking ? `Press again to delete "${s.name}"` : `Delete "${s.name}"`, asking ? 'Delete' : '✕');
        li.append(input, up, down, del);
        return li;
      }
      if (i === prefs.song) li.classList.add('active');
      const load = button('song-load', 'load', i, `${s.name}, ${s.bpm} BPM, ${s.beatsPerBar} beats per bar`, '');
      const num = document.createElement('span');
      num.className = 'song-num';
      num.textContent = String(i + 1);
      const name = document.createElement('span');
      name.className = 'song-name';
      name.textContent = s.name;
      const dots = document.createElement('span');
      dots.className = 'song-dots';
      dots.append(...s.accents.map((a) => Object.assign(document.createElement('i'), { className: `a${a}` })));
      const bpm = document.createElement('span');
      bpm.className = 'song-bpm';
      bpm.textContent = String(s.bpm);
      load.append(num, name, dots, bpm);
      li.append(load);
      // Picked, then changed: offer to keep the change in the song.
      if (i === prefs.song && changed) li.append(button('btn song-update', 'update', i, `Save the current settings to "${s.name}"`, 'Save'));
      return li;
    }),
  );
}

songList.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
  if (!b) return;
  const i = Number(b.dataset.i);
  const s = prefs.songs[i];
  if (!s) return;
  const asked = confirmDelete;
  confirmDelete = -1;
  if (b.dataset.act === 'load') {
    metro.unlock();
    loadSong(i);
  } else if (b.dataset.act === 'update') {
    prefs.songs[i] = { ...songNow(), name: s.name };
    saveSongs();
  } else if (b.dataset.act === 'up' || b.dataset.act === 'down') {
    const j = i + (b.dataset.act === 'up' ? -1 : 1);
    if (!prefs.songs[j]) return;
    [prefs.songs[i], prefs.songs[j]] = [prefs.songs[j], prefs.songs[i]];
    if (prefs.song === i) prefs.song = j;
    else if (prefs.song === j) prefs.song = i;
    saveSongs();
    songList.querySelector<HTMLElement>(`[data-act="${b.dataset.act}"][data-i="${j}"]:not(:disabled)`)?.focus();
  } else if (b.dataset.act === 'delete') {
    if (asked !== i) {
      confirmDelete = i;
      renderSetlist();
      songList.querySelector<HTMLElement>(`[data-act="delete"][data-i="${i}"]`)?.focus();
      return;
    }
    prefs.songs.splice(i, 1);
    if (prefs.song === i) prefs.song = -1;
    else if (prefs.song > i) prefs.song--;
    saveSongs();
  }
});
// Renames are saved when the field is left (or Enter is pressed), so the list isn't rebuilt mid-typing.
songList.addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const s = prefs.songs[Number(input.dataset.i)];
  if (!s || !input.matches('.song-rename')) return;
  const name = input.value.trim().slice(0, SONG_NAME_MAX);
  if (name) s.name = name;
  saveSongs();
});
songList.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.target as HTMLElement).matches('.song-rename')) (e.target as HTMLInputElement).blur();
});

// Naming a new song happens in the card itself (prompt() is blocked in some embedded browsers).
const songName = $<HTMLInputElement>('songName');
function setNaming(on: boolean) {
  namingSong = on;
  renderSetlist();
  if (on) {
    songName.value = '';
    songName.focus();
  } else $('saveSong').focus();
}
$('saveSong').addEventListener('click', () => setNaming(true));
$('songCancel').addEventListener('click', () => setNaming(false));
songName.addEventListener('keydown', (e) => e.key === 'Escape' && (e.preventDefault(), setNaming(false)));
$('songForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = songName.value.trim().slice(0, SONG_NAME_MAX);
  if (!name) return songName.focus();
  if (prefs.songs.length < MAX_SONGS) {
    prefs.songs.push({ ...songNow(), name });
    prefs.song = prefs.songs.length - 1;
    save();
  }
  setNaming(false);
});
$('setlistEdit').addEventListener('click', () => {
  editingSetlist = !editingSetlist;
  namingSong = false;
  confirmDelete = -1;
  renderSetlist();
});

// Sharing: as a link (fits a band chat) or as a file. Importing a file or opening a link replaces the whole list; the old one is kept so it can be restored.
const setlistUrl = () => `${location.origin}${location.pathname}#/setlist/${encodeSetlist(prefs.songs)}`;
$('shareSetlist').addEventListener('click', async () => {
  const url = setlistUrl();
  if (navigator.share) return navigator.share({ title: 'ClickSync setlist', url }).catch(() => {});
  try {
    await navigator.clipboard.writeText(url);
    showToast('Setlist link copied');
  } catch {
    showToast("Couldn't copy the link. Use Export instead.");
  }
});
$('exportSetlist').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([setlistFile(prefs.songs)], { type: 'application/json' }));
  a.download = 'clicksync-setlist.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
const setlistFileInput = $<HTMLInputElement>('setlistFile');
$('restoreSetlist').addEventListener('click', restoreSetlist);
$('importSetlist').addEventListener('click', () => setlistFileInput.click());
setlistFileInput.addEventListener('change', async () => {
  const file = setlistFileInput.files?.[0];
  setlistFileInput.value = '';
  if (!file) return;
  let songs: Song[] = [];
  try {
    songs = parseSetlistFile(await file.text());
  } catch {}
  replaceSetlist(songs);
});

/** Opened from a shared setlist link: adds its songs and clears the link from the address bar. */
function openSetlistLink() {
  const data = location.hash.match(/^#\/setlist\/([\w-]+)$/)?.[1];
  if (!data) return;
  history.replaceState(null, '', location.pathname);
  replaceSetlist(decodeSetlist(data));
}

// ---------- mute ----------
const muteBtn = $('mute');
function setMuted(m: boolean) {
  prefs.muted = m;
  save();
  metro.setMuted(m);
  muteBtn.setAttribute('aria-pressed', String(m));
  muteBtn.setAttribute('aria-label', m ? 'Unmute click' : 'Mute click');
  muteBtn.title = m ? 'Unmute (M)' : 'Mute (M)';
  $('mutedBadge').hidden = !m;
  if (settings.open) renderSettings();
  if (calibDialog.open) renderCalibration();
  sendInfo();
  sendRoster();
}
muteBtn.addEventListener('click', () => {
  metro.unlock();
  setMuted(!prefs.muted);
});

// Keyboard shortcuts (? lists them). Page Up / Page Down also come from Bluetooth page-turner pedals.
document.addEventListener('keydown', (e) => {
  if (locked || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).matches('input, textarea, select, dialog *')) return;
  const key = e.key.toLowerCase();
  if (key === 'm') setMuted(!prefs.muted);
  if (key === 'f') setFocus(!prefs.focus);
  if (key === '?') {
    e.preventDefault();
    keysDialog.showModal();
  }
  if (role === 'listener') return;
  if (e.code === 'Space') {
    e.preventDefault();
    $('play').click();
  }
  const step = e.shiftKey ? 5 : 1;
  if (key === 'arrowup' || key === 'arrowright') {
    e.preventDefault();
    setBpm(current().bpm + step);
  }
  if (key === 'arrowdown' || key === 'arrowleft') {
    e.preventDefault();
    setBpm(current().bpm - step);
  }
  if (key === 't' && !e.repeat) tap(e.timeStamp);
  // e.code, so digits work on every keyboard layout (on French ones they need Shift otherwise).
  const digit = e.code.match(/^(?:Digit|Numpad)([1-9])$/)?.[1];
  if (digit) loadSong(Number(digit) - 1);
  if (key === 'pagedown' || key === 'n') {
    e.preventDefault();
    stepSong(1);
  }
  if (key === 'pageup' || key === 'p') {
    e.preventDefault();
    stepSong(-1);
  }
});

// ---------- session controls ----------
$('host').addEventListener('click', () => startHost());
$('end').addEventListener('click', leave);
$('leave').addEventListener('click', leave);

$('share').addEventListener('click', async () => {
  const url = shareUrl();
  if (navigator.share) return navigator.share({ title: 'ClickSync', text: `Join my ClickSync session ${code}`, url }).catch(() => {});
  await navigator.clipboard.writeText(url);
  $('share').textContent = 'Link copied';
  setTimeout(() => ($('share').textContent = 'Share link'), 1500);
});

const joinDialog = $<HTMLDialogElement>('joinDialog');
const installDialog = $<HTMLDialogElement>('installDialog');
const keysDialog = $<HTMLDialogElement>('keysDialog');
function openJoin(roomCode: string) {
  if (role !== 'solo') return;
  $('joinCode').textContent = roomCode;
  $<HTMLInputElement>('joinName').value = prefs.name;
  joinDialog.showModal();
}

$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = $<HTMLInputElement>('code').value.trim().toUpperCase();
  if (c.length === 5) openJoin(c);
  else $('code').focus();
});
$('joinDialogForm').addEventListener('submit', () => {
  prefs.name = $<HTMLInputElement>('joinName').value.trim();
  save();
  startListener($('joinCode').textContent!);
});
joinDialog.querySelector('[data-close]')!.addEventListener('click', () => joinDialog.close());

const routeCode = () => location.hash.match(/^#\/join\/([A-Z0-9]{5})$/i)?.[1].toUpperCase();
window.addEventListener('hashchange', () => {
  const c = routeCode();
  if (c) openJoin(c);
  openSetlistLink();
});

// ---------- settings ----------
const settings = $<HTMLDialogElement>('settings');
const calibDialog = $<HTMLDialogElement>('calibDialog');
const volume = $<HTMLInputElement>('volume');
const latency = $<HTMLInputElement>('latency');
const profileSelect = $<HTMLSelectElement>('profile');
const flashToggle = $<HTMLInputElement>('flashToggle');
const hostChangesToggle = $<HTMLInputElement>('hostChangesToggle');
const accentStrength = $<HTMLInputElement>('accentStrength');
const subLevel = $<HTMLInputElement>('subLevel');
const pct = (v: number) => `${Math.round(v * 100)}%`;

const ms = (v: number) => `${v > 0 ? '+' : ''}${v} ms`;

function renderSettings() {
  volume.value = String(prefs.volume);
  $('volumeOut').textContent = pct(prefs.volume);
  accentStrength.value = String(prefs.accent);
  $('accentOut').textContent = pct(prefs.accent);
  subLevel.value = String(prefs.subLevel);
  $('subLevelOut').textContent = pct(prefs.subLevel);
  const p = profile();
  $('calibSummaryName').textContent = p.name;
  $('calibSummaryState').textContent = p.calibrated ? `Offset ${ms(p.latency)}` : 'Not calibrated yet';
  $('calibSummaryState').classList.toggle('needs', !p.calibrated);
  flashToggle.checked = prefs.flash;
  hostChangesToggle.checked = prefs.hostChanges;
  document.querySelectorAll<HTMLElement>('[data-sound]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.sound === prefs.sound));
  });
  document.querySelectorAll<HTMLElement>('[data-subsound]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.subsound === prefs.subSound));
  });
  document.querySelectorAll<HTMLElement>('#theme [data-theme]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.theme === prefs.theme));
  });
  document.querySelectorAll<HTMLElement>('#look [data-look]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.look === prefs.look));
  });
}

/** The calibration popup: headphone profile, tap test and fine-tune slider. */
function renderCalibration() {
  profileSelect.replaceChildren(...prefs.profiles.map((p, i) => new Option(`${p.name} (${p.calibrated ? ms(p.latency) : 'not calibrated'})`, String(i))));
  profileSelect.value = String(prefs.profile);
  $<HTMLButtonElement>('deleteProfile').disabled = prefs.profiles.length < 2;
  latency.value = String(profile().latency);
  $('latencyOut').textContent = ms(profile().latency);
  $('calibMuted').hidden = !prefs.muted;
  calibStart.disabled = prefs.muted || calibLocked;
  $('reported').textContent = metro.unlocked ? `The browser reports ${metro.outputLatencyMs} ms, which is already included.` : '';
}

$('openSettings').addEventListener('click', () => {
  renderSettings();
  settings.showModal();
});
$('openKeys').addEventListener('click', () => {
  settings.close(); // one popup at a time
  keysDialog.showModal();
});
for (const d of [settings, calibDialog, joinDialog, installDialog, keysDialog]) d.addEventListener('click', (e) => e.target === d && d.close());

// ---------- add to home screen ----------
// Chrome, Edge and Samsung Internet (Android and desktop) hand the page a beforeinstallprompt event
// that opens their real install dialog from our button. Safari on iPhone/iPad has no such API: a
// page can't add itself there, so the button shows the Share → Add to Home Screen steps instead.
// Firefox on Android has no API either and gets the browser-menu steps.
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
let installPrompt: InstallPromptEvent | undefined;
const installField = $('installField');
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
// iPadOS presents itself as a Mac; a touch screen gives it away.
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const touchDevice = matchMedia('(pointer: coarse)').matches;
// Already running from the home screen: nothing to offer. Otherwise offer it on phones and tablets,
// and on desktop only where the browser can actually install.
installField.hidden = standalone() || !(isIos || touchDevice);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // we offer it from Settings instead of the browser's own banner
  installPrompt = e as InstallPromptEvent;
  installField.hidden = standalone();
});
window.addEventListener('appinstalled', () => {
  installPrompt = undefined;
  installField.hidden = true;
});

$('installApp').addEventListener('click', async () => {
  if (installPrompt) {
    const p = installPrompt;
    installPrompt = undefined; // each event can only be used once
    await p.prompt();
    const { outcome } = await p.userChoice;
    if (outcome === 'accepted') installField.hidden = true;
    return;
  }
  $('installStepsIos').hidden = !isIos;
  $('installStepsOther').hidden = isIos;
  settings.close(); // one popup at a time
  installDialog.showModal();
});

// While a popup is open, a swipe scrolls the popup and never the page behind it. The CSS
// (overflow: hidden on the page, overscroll-behavior on the popup) covers most phones; this
// catches the rest: older iOS scrolls the page through overflow: hidden, and a swipe on the dimmed
// backdrop, or one past the popup's top or bottom, would otherwise move the page.
let lastTouch: { x: number; y: number } | undefined;
document.addEventListener(
  'touchstart',
  (e) => {
    const t = e.touches[0];
    lastTouch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : undefined;
  },
  { passive: true },
);
document.addEventListener(
  'touchmove',
  (e) => {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
    if (!dialog || !lastTouch || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - lastTouch.x;
    const dy = t.clientY - lastTouch.y;
    lastTouch = { x: t.clientX, y: t.clientY };
    const target = e.target as Element;
    // Sideways moves and sliders are left alone: dragging a slider must keep working.
    if (!e.cancelable || dy === 0 || Math.abs(dx) > Math.abs(dy) || target.matches('input[type="range"]')) return;
    if (!scrollsInDialog(target, dialog, t, dy)) e.preventDefault();
  },
  { passive: false },
);

/** Whether a vertical swipe by `dy` at touch `t` scrolls something inside the open `dialog`. */
function scrollsInDialog(target: Element, dialog: HTMLDialogElement, t: Touch, dy: number) {
  const r = dialog.getBoundingClientRect();
  if (t.clientX < r.left || t.clientX > r.right || t.clientY < r.top || t.clientY > r.bottom) return false; // on the backdrop
  for (let el: Element | null = target; el && dialog.contains(el); el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if (el !== dialog && oy !== 'auto' && oy !== 'scroll') continue;
    const max = el.scrollHeight - el.clientHeight;
    // A finger moving up (dy < 0) scrolls down.
    if (max > 1 && (dy < 0 ? el.scrollTop < max - 1 : el.scrollTop > 0)) return true;
  }
  return false;
}

volume.addEventListener('input', () => {
  prefs.volume = Number(volume.value);
  metro.setVolume(prefs.volume);
  $('volumeOut').textContent = pct(prefs.volume);
  metro.preview(1);
  save();
});
accentStrength.addEventListener('input', () => {
  prefs.accent = Number(accentStrength.value);
  metro.setAccentStrength(prefs.accent);
  $('accentOut').textContent = pct(prefs.accent);
  metro.preview(3, prefs.subdivision);
  save();
});
latency.addEventListener('input', () => setLatency(Number(latency.value)));
flashToggle.addEventListener('change', () => {
  prefs.flash = flashToggle.checked;
  save();
});
hostChangesToggle.addEventListener('change', () => {
  prefs.hostChanges = hostChangesToggle.checked;
  save();
});
document.querySelectorAll<HTMLElement>('[data-sound]').forEach((b) =>
  b.addEventListener('click', () => {
    setSound(b.dataset.sound as Sound);
    metro.unlock();
    metro.preview(3, prefs.subdivision);
  }),
);
// Subdivision previews use at least eighths, so there is something between the beats to hear.
const previewSubs = () => metro.preview(2, Math.max(2, prefs.subdivision));
document.querySelectorAll<HTMLElement>('[data-subsound]').forEach((b) =>
  b.addEventListener('click', () => {
    setSubSound(b.dataset.subsound as SubSound);
    metro.unlock();
    previewSubs();
  }),
);
subLevel.addEventListener('input', () => {
  prefs.subLevel = Number(subLevel.value);
  metro.setSubLevel(prefs.subLevel);
  $('subLevelOut').textContent = pct(prefs.subLevel);
  previewSubs();
  save();
});

document.querySelectorAll<HTMLElement>('#theme [data-theme]').forEach((b) =>
  b.addEventListener('click', () => {
    prefs.theme = b.dataset.theme as typeof prefs.theme;
    save();
    applyTheme();
    renderSettings();
  }),
);

document.querySelectorAll<HTMLElement>('#look [data-look]').forEach((b) =>
  b.addEventListener('click', () => {
    prefs.look = b.dataset.look as typeof prefs.look;
    save();
    applyTheme();
    renderSettings();
  }),
);

function setLatency(ms: number) {
  profile().latency = clamp(Math.round(ms), -100, 400);
  profile().calibrated = true;
  if (metro.unlocked) profile().reported = metro.outputLatencyMs; // baseline for the drift warning
  applyProfile();
}

function applyProfile() {
  metro.latencyMs = profile().latency;
  outputChanged = false; // picking or changing a profile acknowledges a device change
  save();
  renderSettings();
  renderCalibration();
  renderLatencyWarn();
  renderCalibWarn();
}

// ---------- calibration shortcut ----------
// The headphone button in the header opens calibration directly. Until the current headphone
// profile has been calibrated it carries a warning dot, and the main card shows a reminder.
const CALIB_SNOOZE_KEY = 'calibSnoozed';
function openCalibration() {
  if (settings.open) settings.close(); // one popup at a time
  renderCalibration();
  if (!calibDialog.open) calibDialog.showModal();
  calibStart.focus();
}

function renderCalibWarn() {
  const needed = !profile().calibrated;
  const btn = $('calibrate');
  btn.classList.toggle('needs', needed);
  btn.title = needed ? `"${profile().name}" is not calibrated yet – tap to calibrate` : 'Calibrate headphones';
  btn.setAttribute('aria-label', needed ? 'Calibrate headphones (not calibrated yet)' : 'Calibrate headphones');
  let snoozed = false;
  try {
    snoozed = sessionStorage.getItem(CALIB_SNOOZE_KEY) === profile().name;
  } catch {}
  // One alert at a time: the "delay changed" warning already points to recalibrating.
  const show = needed && !snoozed && $('latencyWarn').hidden;
  $('calibWarn').hidden = !show;
  if (show) {
    $('calibWarnText').textContent = `"${profile().name}" isn't calibrated yet, so your click may be off from the others.`;
  }
}

$('calibrate').addEventListener('click', openCalibration);
$('openCalib').addEventListener('click', openCalibration);
$('calibWarnGo').addEventListener('click', openCalibration);
$('calibWarnLater').addEventListener('click', () => {
  try {
    sessionStorage.setItem(CALIB_SNOOZE_KEY, profile().name);
  } catch {}
  renderCalibWarn();
});

// ---------- latency drift warning ----------
// The browser's reported output latency is already compensated automatically. But the manual offset
// on top of it was measured for one setup, so if the report jumps or the output device changes,
// the user is probably on other headphones (or Bluetooth renegotiated) and should re-check.
const DRIFT_WARN_MS = 20;
let outputChanged = false;
function checkLatencyDrift() {
  if (!metro.unlocked) return;
  const p = profile();
  if (p.reported === undefined) {
    p.reported = metro.outputLatencyMs; // first time we know it for this profile
    save();
  }
  renderLatencyWarn();
}

function renderLatencyWarn() {
  const p = profile();
  const now = metro.outputLatencyMs;
  const drift = metro.unlocked && p.reported !== undefined && Math.abs(now - p.reported) >= DRIFT_WARN_MS;
  const show = drift || outputChanged;
  $('latencyWarn').hidden = !show;
  renderCalibWarn();
  if (!show) return;
  $('latencyWarnText').textContent = drift
    ? `The phone now reports ${now} ms audio delay, it was ${p.reported} ms when "${p.name}" was set. ClickSync adjusts for the reported part, but if the click feels off, recalibrate or pick the right headphone profile.`
    : `The audio output changed (headphones connected or disconnected?). Check that "${p.name}" is the right headphone profile.`;
}

navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  outputChanged = true;
  renderLatencyWarn();
});

$('latencyDismiss').addEventListener('click', () => {
  // Accept the new situation as the baseline for this profile.
  if (metro.unlocked) profile().reported = metro.outputLatencyMs;
  outputChanged = false;
  save();
  renderLatencyWarn();
});
$('latencyRecal').addEventListener('click', openCalibration);

profileSelect.addEventListener('change', () => {
  prefs.profile = Number(profileSelect.value);
  applyProfile();
});
$('addProfile').addEventListener('click', () => {
  const name = prompt('Name these headphones, e.g. "AirPods"')?.trim();
  if (!name) return;
  prefs.profiles.push({ name: name.slice(0, 30), latency: 0 });
  prefs.profile = prefs.profiles.length - 1;
  applyProfile();
  $('tapResult').textContent = 'Now calibrate them with the tap test or the slider.';
});
$('deleteProfile').addEventListener('click', () => {
  if (prefs.profiles.length < 2 || !confirm(`Delete "${profile().name}"?`)) return;
  prefs.profiles.splice(prefs.profile, 1);
  prefs.profile = 0;
  applyProfile();
});

// Calibration: start it explicitly, tap on a separate pad, and lock the start button briefly
// afterwards so trailing taps can't begin (and spoil) another run.
const TAPS_NEEDED = 10;
const RESTART_LOCK_MS = 1500;
let calib: number[] = [];
let calibRunning = false;
let calibStartedClick = false; // solo only: we started the click for the test, so we stop it again
const calibStart = $<HTMLButtonElement>('calibStart');
const calibRun = $('calibRun');
const calibProgress = $<HTMLProgressElement>('calibProgress');
const tapResult = $('tapResult');
tapResult.dataset.hint = tapResult.textContent ?? ''; // the instruction shown before a run
let calibLock: ReturnType<typeof setTimeout> | undefined;
let calibLocked = false;

function showCalib(running: boolean) {
  calibRunning = running;
  calib = [];
  calibStart.hidden = running;
  calibRun.hidden = !running;
  calibProgress.value = 0;
  $('tapPadCount').textContent = `${TAPS_NEEDED} taps to go`;
}

function endCalib(message: string, done = false) {
  showCalib(false);
  if (calibStartedClick && role === 'solo') change({ playing: false });
  calibStartedClick = false;
  tapResult.textContent = message;
  if (!done) return;
  calibStart.textContent = 'Calibrate again';
  calibLocked = true;
  renderCalibration();
  clearTimeout(calibLock);
  calibLock = setTimeout(() => {
    calibLocked = false;
    renderCalibration();
  }, RESTART_LOCK_MS);
}

$('calibUnmute').addEventListener('click', () => setMuted(false));

calibStart.addEventListener('click', () => {
  if (prefs.muted) return;
  metro.unlock();
  if (!current().playing) {
    if (role === 'solo') {
      change({ playing: true });
      calibStartedClick = true;
    } else {
      tapResult.textContent = role === 'host' ? 'Press Start on the main screen first, then calibrate.' : 'Wait for the host to start the click, then calibrate.';
      return;
    }
  }
  tapResult.textContent = '';
  showCalib(true);
});
$('calibCancel').addEventListener('click', () => endCalib('Calibration cancelled.'));
calibDialog.addEventListener('close', () => calibRunning && endCalib(tapResult.dataset.hint ?? ''));

$('tapPad').addEventListener('pointerdown', (e) => {
  if (!calibRunning) return;
  if (!current().playing || !metro.playing) return endCalib('The click stopped, so calibration was cancelled.');
  const t = e.timeStamp - performance.now() + clock.now();
  let nearest = Infinity;
  for (let k = nextTick(segments, t - 2500), n = 0; k && k.time < t + 2500 && n < 500; k = nextTick(segments, k.time), n++) {
    if (k.sub === 0 && Math.abs(k.time - t) < Math.abs(nearest - t)) nearest = k.time;
  }
  if (!Number.isFinite(nearest)) return;
  calib.push(t - nearest);
  if (calib.length < TAPS_NEEDED) {
    calibProgress.value = calib.length;
    $('tapPadCount').textContent = `${TAPS_NEEDED - calib.length} taps to go`;
    return;
  }
  const sorted = calib.slice(2).sort((a, b) => a - b);
  const median = Math.round(sorted[Math.floor(sorted.length / 2)]);
  setLatency(profile().latency + median);
  endCalib(`Done! Adjusted by ${median > 0 ? '+' : ''}${median} ms and saved to "${profile().name}". Fine-tune by ear with the slider.`, true);
});

// Listeners can change their name after joining; the host's list updates right away.
const listenName = $<HTMLInputElement>('listenName');
listenName.addEventListener('input', () => {
  prefs.name = listenName.value.trim().slice(0, 20);
  save();
  sendInfo();
});
const hostName = $<HTMLInputElement>('hostName');
hostName.addEventListener('input', () => {
  prefs.name = hostName.value.trim().slice(0, 20);
  save();
  sendRoster();
});

// ---------- toast ----------
// A short note at the bottom, e.g. when the host changed your settings. It goes inside an open
// dialog when there is one, since a modal dialog covers everything else.
const toast = document.createElement('div');
toast.className = 'toast';
toast.setAttribute('role', 'status');
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(text: string) {
  (document.querySelector('dialog[open]') ?? document.body).append(toast);
  toast.textContent = text;
  toast.classList.remove('show');
  void toast.offsetWidth; // restart the animation
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3000);
}

// ---------- press and hold: "Override setting to listeners" ----------
// Accents, subdivision and sounds are personal. The host can press and hold one on a touch screen,
// or right-click it with a mouse, to get an "Override setting to listeners" button. It sends the
// setting to every listener and leaves the host's own settings as they are.
const HOLD_MS = 500;
const tip = document.createElement('div');
tip.className = 'push-tip';
tip.hidden = true;
const tipBtn = document.createElement('button');
tipBtn.type = 'button';
tipBtn.className = 'btn primary';
tipBtn.textContent = 'Override setting to listeners';
const tipWhat = document.createElement('div');
tipWhat.className = 'push-tip-what';
tip.append(tipWhat, tipBtn);
let tipAction: (() => void) | undefined;
let tipAnchor: HTMLElement | undefined;

/** Shows the tip at `anchor`; `what` says what will be sent. */
function openTip(anchor: HTMLElement, what: string, action: () => void) {
  tipAction = action;
  tipWhat.textContent = what;
  tipAnchor = anchor;
  (anchor.closest('dialog') ?? document.body).append(tip);
  tip.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const left = clamp(r.left + r.width / 2 - w / 2, 8, innerWidth - w - 8);
  const above = r.top - h - 12 >= 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${above ? r.top - h - 12 : r.bottom + 12}px`;
  tip.style.setProperty('--arrow-x', `${clamp(r.left + r.width / 2 - left, 16, w - 16)}px`);
  tip.dataset.side = above ? 'above' : 'below';
  anchor.classList.add('holding');
  tipBtn.focus({ preventScroll: true });
  navigator.vibrate?.(12);
}

function closeTip() {
  if (tip.hidden) return;
  tip.hidden = true;
  tipAction = undefined;
  tipAnchor?.classList.remove('holding');
  tipAnchor = undefined;
}

tipBtn.addEventListener('click', () => {
  const action = tipAction;
  closeTip();
  action?.();
});
// Anything else closes it: a tap elsewhere, Escape, scrolling, or the page changing size.
document.addEventListener('pointerdown', (e) => !tip.contains(e.target as Node) && closeTip(), true);
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Escape' || tip.hidden) return;
    e.preventDefault(); // close the tip, not the dialog behind it
    e.stopPropagation();
    closeTip();
  },
  true,
);
document.addEventListener('scroll', closeTip, true);
addEventListener('resize', closeTip);
for (const d of [settings, calibDialog, joinDialog, installDialog, keysDialog]) d.addEventListener('close', closeTip);

/**
 * Host only: pressing and holding (touch or pen) or right-clicking (mouse) an element matching
 * `selector` inside `root` offers `action` for listeners. A mouse hold is just a click.
 */
function holdForListeners(root: HTMLElement, selector: string, offer: (el: HTMLElement) => { what: string; send: () => void }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { x: number; y: number } | undefined;
  let held = false; // swallow the click that follows a hold
  const target = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(selector);
    return el && root.contains(el) ? el : undefined;
  };
  const cancel = () => {
    clearTimeout(timer);
    start = undefined;
  };
  const open = (el: HTMLElement) => {
    cancel();
    held = true;
    const { what, send } = offer(el);
    openTip(el, what, send);
  };
  root.addEventListener('pointerdown', (e) => {
    held = false;
    const el = target(e);
    if (role !== 'host' || !el || e.pointerType === 'mouse' || e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY };
    clearTimeout(timer);
    timer = setTimeout(() => open(el), HOLD_MS);
  });
  root.addEventListener('pointermove', (e) => {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) root.addEventListener(type, cancel);
  // Right-click, Android's long press and the keyboard menu key all arrive here.
  root.addEventListener('contextmenu', (e) => {
    const el = target(e);
    if (!el) return;
    e.preventDefault();
    if (role === 'host' && tipAnchor !== el) open(el);
  });
  root.addEventListener(
    'click',
    (e) => {
      if (!held) return;
      held = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
}

// What the host sends: the accent pattern it has now, or the option it pressed (without selecting it).
holdForListeners(beatsEl, '.beat', () => ({
  what: 'Sends your accent pattern',
  send: () => pushToListeners('accents', myAccents(current().beatsPerBar), 'Accents'),
}));
holdForListeners($('subdivision'), '[data-sub]', (el) => {
  const sub = Number(el.dataset.sub);
  const name = SUB_NAMES[sub][0].toUpperCase() + SUB_NAMES[sub].slice(1);
  return { what: `Subdivision: ${name}`, send: () => pushToListeners('subdivision', sub, name) };
});
holdForListeners(settings, '[data-sound]', (el) => {
  const s = el.dataset.sound as Sound;
  return { what: `Sound: ${SOUND_NAMES[s]}`, send: () => pushToListeners('sound', s, SOUND_NAMES[s]) };
});
holdForListeners(settings, '[data-subsound]', (el) => {
  const s = el.dataset.subsound as SubSound;
  return { what: `Subdivision sound: ${SUB_SOUND_NAMES[s]}`, send: () => pushToListeners('subSound', s, `${SUB_SOUND_NAMES[s]} subdivision sound`) };
});

// ---------- start ----------
setMuted(prefs.muted);
render();
const savedHost = sessionStorage.getItem('hostCode');
if (savedHost) startHost(savedHost);
else if (routeCode()) openJoin(routeCode()!);
openSetlistLink();

if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('./sw.js');
