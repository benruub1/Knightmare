// Move sounds: one primary cue per move (move, capture, castling, en passant
// or promotion) followed by a check/checkmate accent when the move gives one.
// The primary events share the bundled `sound/Chess_move.ogg` sample by
// default; check and checkmate use synth cues. Every event can be replaced by
// a user file (`.ogg`, `.wav` or `.mp3`) and has its own volume. A synth
// fallback keeps the board audible when a sample is missing or unplayable.
//
// The playback engine follows the shape of Lichess lila's UI sound module
// (ui/site/src/sound.ts): one global 100ms gate with latest-call-wins trailing
// playback, volume 0.7 as the base, and the AudioContext resumed inside the
// first user gesture. A move's accent is queued behind the primary cue by the
// same gate, so check/checkmate reads as a short follow-up instead of overlap.

import { parseSquare } from 'chessops';
import { parseFen } from 'chessops/fen';

import {
  DEFAULT_SOUND_VOLUME,
  defaultSoundVolumes,
  emptyCustomSounds,
  type CustomSounds,
  type SoundName,
  type SoundVolumes,
} from './soundEvents';

export type { SoundName } from './soundEvents';

const VOLUME = 0.7; // lila's getVolume() default
const THROTTLE_MS = 100;

// Primary move events share one recording until the user picks another.
const MOVE_SAMPLE = './sound/Chess_move.ogg';
const SAMPLES: Partial<Record<SoundName, string>> = {
  move: MOVE_SAMPLE,
  capture: MOVE_SAMPLE,
  castling: MOVE_SAMPLE,
  enPassant: MOVE_SAMPLE,
  promotion: MOVE_SAMPLE,
};

/** Settings → Sound. Read by every playback and preview. */
export interface SoundPreferences {
  enabled: boolean;
  /** Master volume, 0..1. */
  masterVolume: number;
  volumes: SoundVolumes;
  custom: CustomSounds;
}

const clamp01 = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

let preferences: SoundPreferences = {
  enabled: true,
  masterVolume: 1,
  volumes: defaultSoundVolumes(),
  custom: emptyCustomSounds(),
};

const sampleElements = new Map<string, HTMLAudioElement>();

/** Drop cached elements whose URL is no longer referenced, so replacing a
 *  custom file releases the old (potentially large) data URL. */
const pruneSampleCache = (): void => {
  const keep = new Set(
    [...Object.values(SAMPLES), ...Object.values(preferences.custom)].filter(
      (url): url is string => Boolean(url),
    ),
  );
  for (const url of sampleElements.keys()) {
    if (!keep.has(url)) sampleElements.delete(url);
  }
};

/** Apply the user's Sound settings without rebuilding the audio graph. */
export const setSoundPreferences = (settings: SoundPreferences): void => {
  preferences = {
    enabled: settings.enabled,
    masterVolume: clamp01(settings.masterVolume),
    volumes: { ...defaultSoundVolumes(), ...settings.volumes },
    custom: { ...emptyCustomSounds(), ...settings.custom },
  };
  pruneSampleCache();
};

export interface MoveSoundInput {
  /** SAN of the move, with its '+'/'#' suffix when present. */
  san: string;
  /** UCI of the move; together with `fenBefore` it identifies en passant. */
  uci?: string;
  /** FEN of the position before the move. */
  fenBefore?: string;
}

const isCastling = (san: string): boolean => /^O-O(-O)?/.test(san.replace(/0/g, 'O'));

const isPromotion = (san: string, uci: string | undefined): boolean =>
  san.includes('=') || uci?.length === 5;

/** En passant is invisible in SAN: it looks like an ordinary pawn capture.
 *  The parent position tells us whether the target square is empty. */
const isEnPassant = (uci: string | undefined, fenBefore: string | undefined): boolean => {
  if (!uci || !fenBefore || uci.length < 4) return false;
  const parsed = parseFen(fenBefore);
  if (parsed.isErr) return false;
  const from = parseSquare(uci.slice(0, 2));
  const to = parseSquare(uci.slice(2, 4));
  if (from === undefined || to === undefined) return false;
  const board = parsed.value.board;
  return (
    board.get(from)?.role === 'pawn' &&
    from % 8 !== to % 8 &&
    board.get(to) === undefined
  );
};

/** The primary cue for a move, ignoring check/checkmate. Promotion and en
 *  passant are more specific than the capture they contain, so they win. */
export const moveSoundName = (move: MoveSoundInput): SoundName => {
  if (isPromotion(move.san, move.uci)) return 'promotion';
  if (isEnPassant(move.uci, move.fenBefore)) return 'enPassant';
  if (isCastling(move.san)) return 'castling';
  return move.san.includes('x') ? 'capture' : 'move';
};

/** All cues for a move, in playback order: the primary move cue followed by
 *  check or checkmate when the SAN carries that suffix. */
export const soundsForMove = (move: MoveSoundInput): SoundName[] => {
  const primary = moveSoundName(move);
  if (move.san.includes('#')) return [primary, 'checkmate'];
  if (move.san.includes('+')) return [primary, 'check'];
  return [primary];
};

/** SAN-only classification, kept for callers that have no position context
 *  (en passant then reads as an ordinary capture). */
export const soundsForSan = (san: string): SoundName[] => soundsForMove({ san });

// lila's throttle(delay, play): the first request fires immediately; any
// request while the delay is running collapses into a single trailing call
// carrying the latest arguments. Injectable clock for tests.
export const createSoundGate = (
  play: (name: SoundName, volume: number) => void,
  delayMs = THROTTLE_MS,
  now: () => number = Date.now,
): ((name: SoundName, volume?: number) => void) => {
  let lastAt = Number.NEGATIVE_INFINITY;
  let trailing: { name: SoundName; volume: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = (name: SoundName, volume: number): void => {
    lastAt = now();
    play(name, volume);
  };
  return (name: SoundName, volume = 1) => {
    const remaining = delayMs - (now() - lastAt);
    if (remaining <= 0) {
      fire(name, volume);
      return;
    }
    trailing = { name, volume };
    if (!timer) {
      timer = setTimeout(() => {
        timer = undefined;
        if (trailing) {
          const t = trailing;
          trailing = undefined;
          fire(t.name, t.volume);
        }
      }, remaining);
    }
  };
};

let ctx: AudioContext | undefined;

const audioCtx = (): AudioContext | undefined => {
  if (ctx) return ctx;
  const AC =
    window.AudioContext ??
    (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return undefined;
  ctx = new AC();
  return ctx;
};

interface ToneOptions {
  type: OscillatorType;
  from: number;
  to: number;
  duration: number;
  gain: number;
  delay?: number;
}

const tone = (c: AudioContext, output: AudioNode, opts: ToneOptions): void => {
  const at = c.currentTime + (opts.delay ?? 0);
  const osc = c.createOscillator();
  const amp = c.createGain();
  osc.type = opts.type;
  osc.frequency.setValueAtTime(opts.from, at);
  if (opts.to !== opts.from) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.to), at + opts.duration);
  }
  amp.gain.setValueAtTime(0.0001, at);
  amp.gain.exponentialRampToValueAtTime(Math.max(0.0001, opts.gain), at + 0.006);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + opts.duration);
  osc.connect(amp).connect(output);
  osc.start(at);
  osc.stop(at + opts.duration + 0.01);
};

interface NoiseOptions {
  duration: number;
  gain: number;
  frequency: number;
  q?: number;
  mode?: BiquadFilterType;
  delay?: number;
}

const noise = (c: AudioContext, output: AudioNode, opts: NoiseOptions): void => {
  const at = c.currentTime + (opts.delay ?? 0);
  const frames = Math.max(1, Math.ceil(c.sampleRate * opts.duration));
  const buffer = c.createBuffer(1, frames, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) {
    // A short random burst is a convincing "piece on board" transient and
    // avoids shipping a sampled click.
    data[i] = Math.random() * 2 - 1;
  }
  const source = c.createBufferSource();
  source.buffer = buffer;
  const filter = c.createBiquadFilter();
  filter.type = opts.mode ?? 'bandpass';
  filter.frequency.value = opts.frequency;
  filter.Q.value = opts.q ?? 1;
  const amp = c.createGain();
  amp.gain.setValueAtTime(Math.max(0.0001, opts.gain), at);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + opts.duration);
  source.connect(filter).connect(amp).connect(output);
  source.start(at);
};

const synth: Record<SoundName, (c: AudioContext, output: AudioNode) => void> = {
  move: (c, out) => {
    noise(c, out, { duration: 0.035, gain: 0.5, frequency: 1500, q: 0.8 });
    tone(c, out, { type: 'sine', from: 190, to: 120, duration: 0.07, gain: 0.28 });
  },
  capture: (c, out) => {
    noise(c, out, { duration: 0.055, gain: 0.7, frequency: 900, q: 0.7 });
    tone(c, out, { type: 'triangle', from: 140, to: 70, duration: 0.11, gain: 0.35 });
  },
  castling: (c, out) => {
    noise(c, out, { duration: 0.04, gain: 0.55, frequency: 1300, q: 0.8 });
    tone(c, out, { type: 'sine', from: 180, to: 120, duration: 0.07, gain: 0.3 });
    noise(c, out, { duration: 0.04, gain: 0.5, frequency: 1500, q: 0.8, delay: 0.11 });
    tone(c, out, { type: 'sine', from: 190, to: 120, duration: 0.07, gain: 0.28, delay: 0.11 });
  },
  enPassant: (c, out) => {
    noise(c, out, { duration: 0.04, gain: 0.6, frequency: 1100, q: 0.8 });
    tone(c, out, { type: 'triangle', from: 240, to: 150, duration: 0.08, gain: 0.3 });
    tone(c, out, { type: 'sine', from: 130, to: 90, duration: 0.09, gain: 0.22, delay: 0.06 });
  },
  promotion: (c, out) => {
    tone(c, out, { type: 'triangle', from: 392, to: 392, duration: 0.12, gain: 0.24 });
    tone(c, out, { type: 'triangle', from: 523, to: 523, duration: 0.12, gain: 0.24, delay: 0.1 });
    tone(c, out, { type: 'triangle', from: 784, to: 784, duration: 0.2, gain: 0.26, delay: 0.2 });
  },
  check: (c, out) => {
    tone(c, out, { type: 'square', from: 880, to: 880, duration: 0.09, gain: 0.16 });
    tone(c, out, { type: 'square', from: 1175, to: 1175, duration: 0.12, gain: 0.14, delay: 0.09 });
  },
  checkmate: (c, out) => {
    tone(c, out, { type: 'triangle', from: 392, to: 392, duration: 0.22, gain: 0.24 });
    tone(c, out, { type: 'triangle', from: 330, to: 330, duration: 0.24, gain: 0.22, delay: 0.16 });
    tone(c, out, { type: 'triangle', from: 262, to: 262, duration: 0.4, gain: 0.24, delay: 0.32 });
  },
};

/** Play an audio source through an HTMLAudioElement. Each cue gets its own
 *  clone so overlapping moves do not cut the previous one off. Returns false
 *  when the asset cannot play, which falls through to the synth. */
const playSample = async (url: string, volume: number): Promise<boolean> => {
  if (typeof window === 'undefined') return false;
  const AudioCtor = window.Audio;
  if (!AudioCtor) return false;
  let base = sampleElements.get(url);
  if (!base) {
    base = new AudioCtor(url);
    base.preload = 'auto';
    sampleElements.set(url, base);
  }
  const element = base.cloneNode(true) as HTMLAudioElement;
  element.volume = Math.min(1, Math.max(0, volume));
  try {
    await element.play();
    return true;
  } catch {
    return false;
  }
};

const playOnce = async (name: SoundName, volume: number): Promise<void> => {
  const eventVolume = preferences.volumes[name] ?? DEFAULT_SOUND_VOLUME;
  const level = clamp01(volume * VOLUME * preferences.masterVolume * eventVolume);
  if (level <= 0) return;
  const custom = preferences.custom[name];
  if (custom && (await playSample(custom, level))) return;
  const sample = SAMPLES[name];
  if (sample && (await playSample(sample, level))) return;
  const c = audioCtx();
  if (!c) return;
  if (c.state === 'suspended') {
    try {
      await c.resume();
    } catch {
      return;
    }
  }
  const master = c.createGain();
  master.gain.value = level;
  master.connect(c.destination);
  synth[name](c, master);
};

const gate = createSoundGate((name, volume) => {
  if (!preferences.enabled) return;
  void playOnce(name, volume);
});

// Create/resume the context inside a user gesture (autoplay policies).
const warm = (): void => {
  void audioCtx()
    ?.resume()
    .catch(() => {});
};
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('pointerdown', warm, { once: true });
  window.addEventListener('keydown', warm, { once: true });
}

export const playMoveSound = (move: MoveSoundInput): void => {
  for (const name of soundsForMove(move)) gate(name);
};

/** Play one sound immediately (Settings → Sound preview). Ignores the enabled
 *  switch so an event can be checked while sounds are muted; its own volume
 *  and the master volume still apply. */
export const previewSound = (name: SoundName): void => {
  void playOnce(name, 1);
};
