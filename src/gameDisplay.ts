// Player names shown for a game row.
//
// An online game is identified by the online account first and the person
// second: `chess_master (Klaas de Vries)`. OTB games keep the participant's
// actual name, preferring the linked player's current canonical name. The
// original PGN participant name is only displayed, never rewritten.

export interface ParticipantNames {
  whiteName: string | null;
  blackName: string | null;
  whitePlayerName: string | null;
  blackPlayerName: string | null;
  whiteAccountName: string | null;
  blackAccountName: string | null;
  sourcePlatform?: string | null;
}

export type ParticipantColor = 'white' | 'black';

export interface ParticipantNameInput {
  /** Name recorded in the game (PGN). */
  original: string | null;
  /** Current canonical name of the linked player. */
  player: string | null;
  /** Username of that player's account on this game's platform. */
  account: string | null;
  /** True when the game came from an online platform. */
  online: boolean;
}

/** Label for one participant, shared by the library and the opened game. */
export const participantNameLabel = ({
  original,
  player,
  account,
  online,
}: ParticipantNameInput): string => {
  // The account that belongs to this game's platform comes first, the person
  // second. The name is never guessed from the player alone.
  if (account) {
    return player && player.toLowerCase() !== account.toLowerCase()
      ? `${account} (${player})`
      : account;
  }
  // An online game must not show a canonical name without its account: the
  // PGN name is what that game actually recorded.
  if (online) return original ?? 'Unknown';
  return player ?? original ?? 'Unknown';
};

const field = (
  row: ParticipantNames,
  color: ParticipantColor,
  kind: 'Name' | 'PlayerName' | 'AccountName',
): string | null => {
  const key = `${color}${kind}` as keyof ParticipantNames;
  const value = row[key];
  return typeof value === 'string' && value.trim() ? value : null;
};

/** Label for one side of a game row. */
export const participantLabel = (
  row: ParticipantNames,
  color: ParticipantColor,
): string =>
  participantNameLabel({
    original: field(row, color, 'Name'),
    player: field(row, color, 'PlayerName'),
    account: field(row, color, 'AccountName'),
    online: Boolean(row.sourcePlatform),
  });

export const participantLabels = (
  row: ParticipantNames,
): { white: string; black: string } => ({
  white: participantLabel(row, 'white'),
  black: participantLabel(row, 'black'),
});
