// The chess events that can carry a sound. Shared by preferences (storage and
// validation), the playback engine (cue selection) and Settings → Sound (one
// row per event), so there is exactly one list of names and labels.
//
// A move maps to one primary cue, plus an optional check/checkmate accent.
// Custom files are validated by extension and size here; the browser decodes
// `.ogg`, `.wav` and `.mp3` natively.

export const SOUND_EVENTS = [
  { name: 'move', label: 'Move' },
  { name: 'capture', label: 'Capture' },
  { name: 'castling', label: 'Castling' },
  { name: 'enPassant', label: 'En passant' },
  { name: 'promotion', label: 'Promotion' },
  { name: 'check', label: 'Check' },
  { name: 'checkmate', label: 'Checkmate' },
] as const;

export type SoundName = (typeof SOUND_EVENTS)[number]['name'];

/** Per-event volume, 0..1, multiplied by the master volume. */
export type SoundVolumes = Record<SoundName, number>;

/** Per-event custom audio as a data URL; '' uses the bundled/default cue. */
export type CustomSounds = Record<SoundName, string>;

export const SOUND_NAMES: readonly SoundName[] = SOUND_EVENTS.map(event => event.name);

export const DEFAULT_SOUND_VOLUME = 1;

export const defaultSoundVolumes = (): SoundVolumes => ({
  move: DEFAULT_SOUND_VOLUME,
  capture: DEFAULT_SOUND_VOLUME,
  castling: DEFAULT_SOUND_VOLUME,
  enPassant: DEFAULT_SOUND_VOLUME,
  promotion: DEFAULT_SOUND_VOLUME,
  check: DEFAULT_SOUND_VOLUME,
  checkmate: DEFAULT_SOUND_VOLUME,
});

export const emptyCustomSounds = (): CustomSounds => ({
  move: '',
  capture: '',
  castling: '',
  enPassant: '',
  promotion: '',
  check: '',
  checkmate: '',
});

/** The file picker accepts exactly the formats the playback engine supports. */
export const SOUND_FILE_ACCEPT = '.ogg,.wav,.mp3,audio/ogg,audio/wav,audio/mpeg';

/** Custom cues are stored in localStorage, whose quota is roughly 5 MB. A
 *  file this size is far longer than any chess cue needs to be. */
export const MAX_CUSTOM_SOUND_BYTES = 1024 * 1024;

const SOUND_FILE_PATTERN = /\.(ogg|wav|mp3)$/i;

export const isSupportedSoundFile = (fileName: string): boolean =>
  SOUND_FILE_PATTERN.test(fileName);

/** Read-side guard for a persisted custom cue. The data URL may use any audio
 *  MIME type the browser reported; playback falls back to the default cue if
 *  it cannot be decoded. */
export const isSoundDataUrl = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('data:') && value.includes(',');
