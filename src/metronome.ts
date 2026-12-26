import { nextTick, segmentAt, type Segment, type Tick } from './grid';

import cowbellWav from './sounds/cowbell.wav?inline';
import claveWav from './sounds/clave.wav?inline';
import woodWav from './sounds/wood.wav?inline';
import shakerWav from './sounds/shaker.wav?inline';
import cabasaWav from './sounds/cabasa.wav?inline';
import tambourineWav from './sounds/tambourine.wav?inline';

export type Sound = 'sharp' | 'beep' | 'wood' | 'tick' | 'cowbell' | 'clave';
/** What fills the gaps between beats: 'same' = a softer copy of the beat sound, otherwise its own layer. */
export type SubSound = 'same' | 'shaker' | 'cabasa' | 'tambourine';
export const SOUNDS: Sound[] = ['sharp', 'beep', 'wood', 'tick', 'cowbell', 'clave'];
export const SUB_SOUNDS: SubSound[] = ['same', 'shaker', 'cabasa', 'tambourine'];

/**
 * 'blocked' = the phone has paused or broken our audio and a tap is needed to bring it back.
 * 'asleep' = we released the audio ourselves after a long idle, so the phone drops its lock-screen player.
 */
export type AudioHealth = 'ok' | 'blocked' | 'asleep';

/** One rendered hit: sound, pitch factor and level (0–1) after the limiter. */
interface Hit {
  sound: Sound | SubSound;
  pitch: number;
  level: number;
}

/**
 * Real recordings for the acoustic instruments, from the Versilian Community Sample Library
 * (VCSL, CC0). Each is trimmed to start right on the hit, so it is not heard late. They are
 * inlined into the bundle: always there, offline too, with no loading delay.
 */
const SAMPLES: Partial<Record<Sound | SubSound, string>> = {
  cowbell: cowbellWav,
  clave: claveWav,
  wood: woodWav,
  shaker: shakerWav,
  cabasa: cabasaWav,
  tambourine: tambourineWav,
};

/** Synthesised electronic clicks (no instrument to record). */
interface Tonal {
  /** Base pitch in Hz. */
  freq: number;
  /** Partials: [frequency ratio, amplitude, extra decay in s (0 = same as the body)]. */
  partials: [number, number, number][];
  attack: number;
  /** Time at full level before the decay: this, more than the peak, is what makes a click sound loud. */
  hold: number;
  /** Exponential decay time constant (s). */
  decay: number;
  length: number;
  /** Short noise burst at the start for a crisp edge. */
  noise: number;
}

// Square-ish waves (odd partials) carry more energy than a sine at the same peak, and 2-4 kHz is
// where the ear is most sensitive and where a band leaves the most room.
const SQUARE: [number, number, number][] = [1, 3, 5, 7, 9].map((n) => [n, 1 / n, 0]);
const TONAL: Partial<Record<Sound, Tonal>> = {
  sharp: { freq: 2000, partials: SQUARE, attack: 0.0005, hold: 0.012, decay: 0.01, length: 0.06, noise: 0.5 },
  beep: { freq: 1000, partials: [[1, 1, 0]], attack: 0.001, hold: 0.018, decay: 0.018, length: 0.09, noise: 0 },
  tick: { freq: 1800, partials: SQUARE, attack: 0.0003, hold: 0.002, decay: 0.006, length: 0.03, noise: 0.6 },
};

/**
 * How far an accent raises the pitch (1 = up to an octave). A recording only sounds natural with a
 * small step, like a high/low cowbell pair.
 */
const SAMPLE_ACCENT_RANGE = 0.25;

/** Decodes a 16-bit PCM mono WAV data URI. */
function decodeWav(uri: string): { data: Float32Array; rate: number } {
  const bin = atob(uri.slice(uri.indexOf(',') + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  let rate = 44100;
  let pos = 12;
  while (pos + 8 <= view.byteLength) {
    const id = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    const size = view.getUint32(pos + 4, true);
    if (id === 'fmt ') rate = view.getUint32(pos + 12, true);
    if (id === 'data') {
      const n = Math.min(size, view.byteLength - pos - 8) >> 1;
      const data = new Float32Array(n);
      for (let i = 0; i < n; i++) data[i] = view.getInt16(pos + 8 + i * 2, true) / 32768;
      return { data, rate };
    }
    pos += 8 + size + (size & 1);
  }
  return { data: new Float32Array(0), rate };
}

const decoded = new Map<string, { data: Float32Array; rate: number }>();
const noise = () => Math.random() * 2 - 1;

/** Renders one raw (un-normalised) hit at the context's sample rate. */
function render(sound: Sound | SubSound, sr: number, pitch: number): Float32Array<ArrayBuffer> {
  const uri = SAMPLES[sound];
  if (uri) {
    let s = decoded.get(sound);
    if (!s) decoded.set(sound, (s = decodeWav(uri)));
    // Resample to the output rate; reading faster raises the pitch (and shortens the hit).
    const step = (s.rate / sr) * pitch;
    const out = new Float32Array(Math.max(1, Math.floor((s.data.length - 1) / step)));
    for (let i = 0; i < out.length; i++) {
      const p = i * step;
      const k = Math.floor(p);
      out[i] = s.data[k] + (s.data[k + 1] - s.data[k]) * (p - k);
    }
    return out;
  }
  const v = TONAL[sound as Sound] ?? TONAL.sharp!;
  const maxHz = Math.min(sr * 0.45, 16000); // drop partials that would alias
  const f = v.freq * pitch;
  const out = new Float32Array(Math.ceil(v.length * sr));
  for (let i = 0; i < out.length; i++) {
    const t = i / sr;
    const body = t < v.attack ? t / v.attack : t < v.attack + v.hold ? 1 : Math.exp(-(t - v.attack - v.hold) / v.decay);
    let x = 0;
    for (const [ratio, amp, extra] of v.partials) {
      if (f * ratio > maxHz) continue;
      x += amp * Math.sin(2 * Math.PI * f * ratio * t) * (extra ? Math.exp(-t / extra) : 1);
    }
    x *= body;
    if (v.noise && t < 0.002) x += v.noise * noise() * (1 - t / 0.002);
    out[i] = x;
  }
  return out;
}

const LOOKAHEAD_S = 0.12; // schedule audio this far ahead
const HIDDEN_LOOKAHEAD_S = 1.5; // background pages only get timers about once a second
const TIMER_MS = 25;
const IDLE_RELEASE_MS = 30 * 60 * 1000; // nothing playing and no taps for this long: release the audio
const MAX_PER_PASS = 256; // hard stop so a grid bug can never hang the page again
const KEEP_ALIVE_LEVEL = 3e-4; // -70 dBFS at 15 Hz: inaudible, but the phone sees "playing audio"
const KNEE = 0.85; // soft-clip threshold: below it the click is untouched

/** Soft clipper: linear up to KNEE, then curves smoothly into 1.0. Over-gain becomes loudness, not distortion spikes. */
function softClip(x: number) {
  const a = Math.abs(x);
  if (a <= KNEE) return x;
  return Math.sign(x) * (KNEE + (1 - KNEE) * Math.tanh((a - KNEE) / (1 - KNEE)));
}

/**
 * Plays the beat grid with the Web Audio scheduler. Tick times are in host-clock ms;
 * `hostNow` maps them to this device.
 */
export class Metronome {
  /** 0–3 (0–300 %). Above 1 the click is driven into a soft limiter: louder without exceeding full scale. */
  volume = 1;
  /** 0–1: how much accented beats stand out (pitch up, the other beats quieter). */
  accentStrength = 0.5;
  sound: Sound = 'cowbell';
  subSound: SubSound = 'shaker';
  /** 0–1: level of the subdivision clicks. */
  subLevel = 0.6;
  /** Manual calibration: positive = this device's audio is heard late, so play earlier. */
  latencyMs = 0;
  /** Fires when a tick is heard (for visuals). Driven by the clock, so it keeps going even if audio fails. */
  onTick: (t: Tick) => void = () => {};
  /** Fires when the audio health changes. */
  onHealth: (h: AudioHealth) => void = () => {};

  private silenced = false;
  private active = false; // a session is open or the click is playing: keep audio alive
  private ctx?: AudioContext;
  private out?: GainNode;
  private keepAlive?: GainNode;
  private buffers = new Map<string, AudioBuffer>();
  private segments: Segment[] = [];
  private cursor = 0;
  private visCursor = 0;
  private audioOffset = 0; // seconds: audioTime = perfMs / 1000 + audioOffset
  private offsets: number[] = [];
  private scheduled: { time: number; node: AudioBufferSourceNode }[] = [];
  /** Last node per layer: each layer plays one hit at a time. */
  private last: Partial<Record<'main' | 'sub', { src: AudioBufferSourceNode; gain: GainNode }>> = {};
  private lastPreview = 0;
  // health watchdog
  private health: AudioHealth = 'ok';
  private check = { perf: 0, ctx: 0 };
  private stalled = false;
  private badSince = 0;
  private lastRebuild = 0;
  private lastBusy = performance.now();
  private autoRebuilds = 0;

  constructor(private hostNow: () => number) {
    // A worker timer keeps ticking when the page is in the background (main-thread timers get
    // throttled); the main-thread timer is a fallback. Running both is harmless.
    try {
      const src = `setInterval(() => postMessage(0), ${TIMER_MS})`;
      const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = () => this.tick();
    } catch {}
    setInterval(() => this.tick(), TIMER_MS);
    const frame = () => {
      this.flushVisuals();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /** Must run inside a user gesture. Creates the audio, or rebuilds it if the phone broke it. */
  unlock() {
    this.lastBusy = performance.now();
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    try {
      if (nav.audioSession) nav.audioSession.type = 'playback'; // iOS: play even with silent switch on
    } catch {}
    if (!this.ctx || this.ctx.state === 'closed' || this.stalled || (this.ctx.state as string) === 'interrupted') {
      this.build();
    } else if (this.ctx.state !== 'running') {
      this.ctx.resume().catch(() => {});
    }
  }

  /** Called on any tap: fixes audio if it is broken, otherwise does nothing. */
  heal() {
    this.lastBusy = performance.now();
    if (this.ctx ? this.health !== 'ok' || this.ctx.state !== 'running' : this.active) this.unlock();
  }

  resume() {
    this.ctx?.resume().catch(() => {});
  }

  get unlocked() {
    return this.ctx?.state === 'running';
  }

  get audioHealth() {
    return this.health;
  }

  /** Latency the browser reports for the audio output, in ms. */
  get outputLatencyMs() {
    return this.ctx ? Math.round(((this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)) * 1000) : 0;
  }

  get playing() {
    return this.segments.some((s) => s.playing);
  }

  /** While active, an inaudible signal keeps the audio output open (see README: "Audio robustness"). */
  setActive(on: boolean) {
    if (on === this.active) return;
    this.active = on;
    if (this.keepAlive && this.ctx) this.keepAlive.gain.setTargetAtTime(on ? KEEP_ALIVE_LEVEL : 0, this.ctx.currentTime, 0.05);
    if (!on) this.setHealth('ok');
  }

  setSegments(segs: Segment[]) {
    const changed = JSON.stringify(segs) !== JSON.stringify(this.segments);
    this.segments = segs;
    if (!changed || !segs.length) return;
    // Undo anything already scheduled from the newest change onwards, then reschedule right away
    // (in the background the lookahead is long, so waiting for the next timer could miss clicks).
    const from = segs[segs.length - 1].start - 0.5;
    this.scheduled = this.scheduled.filter((q) => {
      if (q.time < from) return true;
      try {
        q.node.stop();
      } catch {}
      return false;
    });
    this.last = {};
    this.cursor = Math.min(this.cursor, from);
    this.schedule();
  }

  setVolume(v: number) {
    this.volume = v;
    this.buffers.clear();
  }

  setSound(s: Sound) {
    this.sound = s;
    this.buffers.clear();
  }

  setSubSound(s: SubSound) {
    this.subSound = s;
    this.buffers.clear();
  }

  setSubLevel(v: number) {
    this.subLevel = v;
    this.buffers.clear();
  }

  setAccentStrength(v: number) {
    this.accentStrength = v;
    this.buffers.clear();
  }

  /** Silences everything on this device, including clicks that are already scheduled. */
  setMuted(m: boolean) {
    this.silenced = m;
    if (!this.out || !this.ctx) return;
    // A very short ramp avoids an audible pop when muting in the middle of a click.
    this.out.gain.setTargetAtTime(m ? 0 : 1, this.ctx.currentTime, 0.005);
  }

  /** Plays a few sample beats (first one accented) so a setting can be heard (only while stopped). */
  preview(beats = 3, subdivision = 1) {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.playing || this.silenced) return;
    if (performance.now() - this.lastPreview < 400) return;
    this.lastPreview = performance.now();
    const beat = 0.4; // 150 BPM
    for (let b = 0; b < beats; b++)
      for (let k = 0; k < subdivision; k++) this.hit(ctx, ctx.currentTime + 0.05 + (b + k / subdivision) * beat, b === 0 && beats > 1, k, subdivision);
  }

  // ---------- audio graph ----------

  private build() {
    const old = this.ctx;
    this.ctx = undefined;
    old?.close().catch(() => {});
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ latencyHint: 'interactive' });
    } catch {
      return;
    }
    this.ctx = ctx;
    if (this.health === 'asleep') this.setHealth('ok');
    this.out = ctx.createGain();
    this.out.gain.value = this.silenced ? 0 : 1;
    this.out.connect(ctx.destination);
    // Keep-alive goes straight to the output, so it keeps working while muted.
    const osc = ctx.createOscillator();
    osc.frequency.value = 15;
    this.keepAlive = ctx.createGain();
    this.keepAlive.gain.value = this.active ? KEEP_ALIVE_LEVEL : 0;
    osc.connect(this.keepAlive).connect(ctx.destination);
    osc.start();

    this.buffers.clear(); // the sample rate may differ
    this.offsets = [];
    this.scheduled = [];
    this.last = {};
    this.cursor = this.hostNow(); // reschedule everything not heard yet on the new context
    this.check = { perf: performance.now(), ctx: 0 };
    this.stalled = false;
    this.badSince = 0;
    this.lastRebuild = performance.now();
    ctx.onstatechange = () => this.watch(true);
    ctx.resume().catch(() => {});
  }

  private buffer(ctx: AudioContext, h: Hit): AudioBuffer {
    const key = `${h.sound}|${h.pitch}|${h.level}`;
    let buf = this.buffers.get(key);
    if (buf) return buf;
    const sr = ctx.sampleRate;
    const data = render(h.sound, sr, h.pitch);
    const n = data.length;
    let peak = 0;
    for (let i = 0; i < n; i++) {
      data[i] *= Math.min(1, (n - 1 - i) / (0.003 * sr)); // fade out: no click at the end
      peak = Math.max(peak, Math.abs(data[i]));
    }
    // Normalise to full scale, apply the volume (over-gain goes into the soft clipper), then the level.
    for (let i = 0; i < n; i++) data[i] = softClip((data[i] / (peak || 1)) * this.volume) * h.level;
    buf = ctx.createBuffer(1, n, sr);
    buf.copyToChannel(data, 0);
    this.buffers.set(key, buf);
    return buf;
  }

  /**
   * Plays one tick. The beat sound is the main layer. A 'same' subdivision is a lower, softer copy
   * of it. Any other subdivision sound is its own layer: it plays on every tick, a bit louder on
   * the beat, under the beat sound (e.g. a shaker under a cowbell).
   */
  private hit(ctx: AudioContext, at: number, accent: boolean, sub: number, subdivision: number) {
    const s = this.accentStrength;
    const beatLevel = 1 - 0.5 * s;
    const nodes: AudioBufferSourceNode[] = [];
    const layered = this.subSound !== 'same' && subdivision > 1;
    if (sub === 0) {
      const pitch = accent ? 1 + s * (SAMPLES[this.sound] ? SAMPLE_ACCENT_RANGE : 1) : 1;
      nodes.push(this.play(ctx, at, 'main', { sound: this.sound, pitch, level: accent ? 1 : beatLevel }));
    } else if (!layered) {
      nodes.push(this.play(ctx, at, 'main', { sound: this.sound, pitch: 0.8, level: beatLevel * this.subLevel }));
    }
    if (layered) nodes.push(this.play(ctx, at, 'sub', { sound: this.subSound, pitch: 1, level: this.subLevel * (sub === 0 ? 1 : 0.75) }));
    return nodes;
  }

  private play(ctx: AudioContext, at: number, layer: 'main' | 'sub', h: Hit) {
    const src = ctx.createBufferSource();
    src.buffer = this.buffer(ctx, h);
    const gain = ctx.createGain();
    src.connect(gain).connect(this.out!);
    src.start(at);
    // One hit at a time per layer, so fast subdivisions never pile up and clip. A recording rings
    // for a while: fade the previous one out over a few ms instead of cutting it (a cut clicks).
    const prev = this.last[layer];
    if (prev) {
      try {
        prev.gain.gain.setTargetAtTime(0, at, 0.004);
        prev.src.stop(at + 0.03);
      } catch {}
    }
    this.last[layer] = { src, gain };
    return src;
  }

  // ---------- scheduling ----------

  private tick() {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = performance.now();
    // Segments keep the history, so the newest one says whether the click is (about to be) playing.
    if (this.segments[this.segments.length - 1]?.playing) this.lastBusy = now;
    else if (now - this.lastBusy > IDLE_RELEASE_MS) return this.release();
    this.watch();
    if (ctx.state === 'running') this.schedule();
  }

  /**
   * Closes the audio after a long idle. The keep-alive tone is what makes iOS show (and keep) its
   * lock-screen "Now Playing" card; with no audio running the card goes away. Any tap, or the host
   * pressing play, brings the audio back (see heal/unlock).
   */
  private release() {
    const ctx = this.ctx;
    if (!ctx) return;
    this.ctx = this.out = this.keepAlive = undefined;
    ctx.onstatechange = null; // closing must not look like a failure to the watchdog
    ctx.close().catch(() => {});
    this.scheduled = [];
    this.last = {};
    try {
      const nav = navigator as Navigator & { audioSession?: { type: string } };
      if (nav.audioSession) nav.audioSession.type = 'auto';
    } catch {}
    this.setHealth('asleep');
  }

  private schedule() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const toPerf = performance.now() - this.hostNow(); // host ms -> local performance ms
    this.updateAudioOffset(ctx);
    const lookahead = document.hidden ? HIDDEN_LOOKAHEAD_S : LOOKAHEAD_S;
    this.cursor = Math.max(this.cursor, this.hostNow() - 1000);
    for (let n = 0; n < MAX_PER_PASS; n++) {
      const tick = nextTick(this.segments, this.cursor);
      if (!tick || tick.time <= this.cursor) break;
      const at = (tick.time + toPerf - this.latencyMs) / 1000 + this.audioOffset;
      if (at > ctx.currentTime + lookahead) break;
      this.cursor = tick.time;
      if (at < ctx.currentTime || tick.accent === 0) continue;
      const subdivision = segmentAt(this.segments, tick.time).subdivision;
      for (const node of this.hit(ctx, at, tick.accent === 2, tick.sub, subdivision)) this.scheduled.push({ time: tick.time, node });
    }
    const old = this.hostNow() - 2000;
    while (this.scheduled.length && this.scheduled[0].time < old) this.scheduled.shift();
  }

  /** Keeps a filtered mapping from performance.now() to the time audio is actually heard. */
  private updateAudioOffset(ctx: AudioContext) {
    const now = performance.now();
    // currentTime runs ahead of what is heard by the processing + output latency.
    const fallback = ctx.currentTime - now / 1000 - ((ctx.outputLatency || 0) + (ctx.baseLatency || 0));
    let offset = fallback;
    const ts = ctx.getOutputTimestamp?.();
    // Trust the output timestamp only when it is fresh and plausible: some browsers return zeros or
    // a frozen value (e.g. after an output switch), which would push every click out of reach.
    if (ts?.contextTime && ts.performanceTime && now - ts.performanceTime < 1000 && ts.performanceTime <= now + 50) {
      const o = ts.contextTime - ts.performanceTime / 1000;
      if (Math.abs(o - fallback) < 1) offset = o;
    }
    // Rolling median (~0.5 s) ignores jitter but settles fast after the device starts.
    this.offsets = [...this.offsets.slice(-19), offset];
    this.audioOffset = [...this.offsets].sort((a, b) => a - b)[this.offsets.length >> 1];
  }

  // ---------- health watchdog ----------

  /**
   * Phones pause or break Web Audio behind our back: iOS "interrupts" it (calls, other apps, Siri,
   * headphones connecting), and some devices keep saying "running" while the clock stops. We
   * resume it, rebuild it if that does not help, and ask for a tap if the browser requires one.
   */
  private watch(force = false) {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = performance.now();
    if (!force && now - this.check.perf < 500) return;
    const wall = (now - this.check.perf) / 1000;
    const advanced = ctx.currentTime - this.check.ctx;
    if (!force) {
      this.stalled = ctx.state === 'running' && wall > 0.4 && advanced < wall * 0.5;
      this.check = { perf: now, ctx: ctx.currentTime };
    }
    const ok = ctx.state === 'running' && !this.stalled;
    if (ok) {
      this.badSince = 0;
      this.autoRebuilds = 0;
      this.setHealth('ok');
      return;
    }
    if (!this.active) return;
    this.badSince ||= now;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    const bad = now - this.badSince;
    // Rebuild only while visible: a hidden iOS page is suspended on purpose and would just fail again.
    // A few tries per episode; after that only a tap (heal/unlock) can help.
    if (bad > 1500 && !document.hidden && now - this.lastRebuild > 5000 && this.autoRebuilds < 3) {
      this.autoRebuilds++;
      this.build();
      this.badSince = now - 1001; // keep reporting 'blocked' until the new context proves itself
    }
    if (bad > 1000) this.setHealth('blocked');
  }

  private setHealth(h: AudioHealth) {
    if (h === this.health) return;
    this.health = h;
    this.onHealth(h);
  }

  // ---------- visuals ----------

  private flushVisuals() {
    const now = this.hostNow();
    if (this.visCursor < now - 1000) this.visCursor = now - 1000;
    let last: Tick | undefined;
    for (let n = 0; n < MAX_PER_PASS; n++) {
      const t = nextTick(this.segments, this.visCursor);
      if (!t || t.time > now || t.time <= this.visCursor) break;
      this.visCursor = t.time;
      last = t;
    }
    if (last && now - last.time < 150) this.onTick(last);
  }
}
