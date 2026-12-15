// Move/capture/check sounds. Moves and captures play the bundled
// `sounds/Chess_move.ogg` sample; check and checkmate remain short WebAudio
// syntheses. Every sampled cue keeps a synth fallback, so a missing or
// unplayable asset never leaves the board silent.
//
// The playback engine follows the shape of Lichess lila's UI sound module
// (ui/site/src/sound.ts): one global 100ms gate with latest-call-wins trailing
// playback, volume 0.7 as the base, SAN-driven layering (capture on 'x',
// check/mate from '+'/'#'), and the AudioContext resumed inside the first user
// gesture.

export type SoundName = 'move' | 'capture' | 'check' | 'checkmate';

const VOLUME = 0.7; // lila's getVolume() default
const THROTTLE_MS = 100;

// Move and capture are deliberately distinct sound names even while they share
// one sample, so capture can get its own recording without changing callers.
const MOVE_SAMPLE = './sounds/Chess_move.ogg';
const SAMPLES: Partial<Record<SoundName, string>> = {
  move: MOVE_SAMPLE,
  capture: MOVE_SAMPLE,
};

/** User preferences, read by every playback. Kept module-local so the engine
 *  (and its tests) stay synchronous; Settings → Sound updates them live. */
let soundEnabled = true;
let soundVolume = 1;

/** Apply the user's Sound settings without rebuilding the audio graph. */
export const setSoundPreferences = (enabled: boolean, volume: number): void => {
  soundEnabled = enabled;
  soundVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
};

// lila's move(): capture on 'x' layered with check/mate from the SAN suffix.
export const soundsForSan = (san: string): SoundName[] => {
  const names: SoundName[] = [san.includes('x') ? 'capture' : 'move'];
  if (san.includes('#')) names.push('checkmate');
  else if (san.includes('+')) names.push('check');
  return names;
};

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
  check: (c, out) => {
    tone(c, out, { type: 'sine', from: 880, to: 880, duration: 0.09, gain: 0.22, delay: 0.01 });
    tone(c, out, { type: 'sine', from: 1175, to: 1175, duration: 0.11, gain: 0.2, delay: 0.09 });
  },
  checkmate: (c, out) => {
    tone(c, out, { type: 'triangle', from: 660, to: 660, duration: 0.12, gain: 0.24, delay: 0.01 });
    tone(c, out, { type: 'triangle', from: 523, to: 523, duration: 0.12, gain: 0.24, delay: 0.12 });
    tone(c, out, { type: 'triangle', from: 392, to: 392, duration: 0.2, gain: 0.26, delay: 0.23 });
  },
};

const sampleElements = new Map<string, HTMLAudioElement>();

/** Play a bundled sample through an HTMLAudioElement. Each cue gets its own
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
  const level = Math.max(0, volume * VOLUME * soundVolume);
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
  if (!soundEnabled) return;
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

export const playMoveSound = (san: string): void => {
  for (const name of soundsForSan(san)) gate(name);
};

/** Play one sound immediately (Settings → Sound preview). Ignores the
 *  enabled switch so the volume can be checked while sounds are muted. */
export const previewSound = (name: SoundName = 'move'): void => {
  void playOnce(name, 1);
};
