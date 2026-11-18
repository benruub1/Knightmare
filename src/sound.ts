// Move/capture/check sounds — a WebAudio port of Lichess lila's engine
// (ui/site/src/sound.ts): buffers decoded once and replayed via independent
// AudioBufferSourceNodes (no element restart artifacts during rapid
// navigation), one global 100ms gate with latest-call-wins trailing playback
// (lila's throttle(100, play) is global, not per-name), volume 0.7 (lila's
// default getVolume), SAN-driven layering (capture on 'x', check/mate from
// '+'/'#'), and the AudioContext resumed inside the first user gesture.
// Assets copied from lila's public/sound/standard set (Check/Checkmate are
// Silence there, by design of the standard set).

export type SoundName = 'move' | 'capture' | 'check' | 'checkmate';

const fileFor: Record<SoundName, string> = {
  move: 'Move',
  capture: 'Capture',
  check: 'Check',
  checkmate: 'Checkmate',
};

const VOLUME = 0.7; // lila's getVolume() default
const THROTTLE_MS = 100;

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

let format: 'mp3' | 'ogg' | undefined;
let ctx: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer | undefined>>();

const pickFormat = (): 'mp3' | 'ogg' => {
  if (!format) format = document.createElement('audio').canPlayType('audio/mpeg') ? 'mp3' : 'ogg';
  return format;
};

const audioCtx = (): AudioContext | undefined => {
  if (ctx) return ctx;
  const AC = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return undefined;
  ctx = new AC();
  return ctx;
};

const load = (name: SoundName): Promise<AudioBuffer | undefined> => {
  const key = `sound/${fileFor[name]}.${pickFormat()}`;
  let pending = buffers.get(key);
  if (!pending) {
    pending = (async () => {
      const c = audioCtx();
      if (!c) return undefined;
      const res = await fetch(key);
      if (!res.ok) return undefined;
      const data = await res.arrayBuffer();
      return await new Promise<AudioBuffer | undefined>(resolve => {
        c.decodeAudioData(data, resolve, () => resolve(undefined));
      });
    })();
    buffers.set(key, pending);
  }
  return pending;
};

const playOnce = async (name: SoundName, volume: number): Promise<void> => {
  const c = audioCtx();
  if (!c) return;
  if (c.state === 'suspended') {
    try {
      await c.resume();
    } catch {
      return;
    }
  }
  const buffer = await load(name);
  if (!buffer) return;
  const source = c.createBufferSource();
  source.buffer = buffer;
  const gain = c.createGain();
  gain.gain.value = volume * VOLUME * soundVolume;
  source.connect(gain).connect(c.destination);
  source.start();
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
