// Identity for unsaved games. A content key (headers + starting position +
// exported tree) identifies the game; the registry maps that key to a stable
// session id so leaving and returning during one app run restores analysis.
// FEN alone is never used as the dataset identity.

export class UnsavedSessionRegistry {
  private readonly byContent = new Map<string, string>();
  private next = 0;

  bind(contentKey: string, sessionId: string): void {
    this.byContent.set(contentKey, sessionId);
  }

  identify(contentKey: string): string {
    const existing = this.byContent.get(contentKey);
    if (existing) return existing;
    const created = `unsaved_${++this.next}`;
    this.byContent.set(contentKey, created);
    return created;
  }
}

export const sessionGameId = (sessionId: string, engineProfileId: string): string =>
  `session:${sessionId}:${engineProfileId}`;
