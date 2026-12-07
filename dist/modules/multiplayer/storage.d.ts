import type { PersistedRoomSession } from './types.js';
/**
 * Persists multiplayer room transcripts strictly inside the plugin's isolated
 * storage folder (~/.gemini/antigravity-toolkit/workspaces/<slug>_<hash>/multiplayer/session.json),
 * never writing files inside the user's target repository.
 */
export declare class MultiplayerStorage {
    private readonly sessionPath;
    constructor(workspacePath: string, customSessionPath?: string);
    getSessionPath(): string;
    loadSession(): PersistedRoomSession | null;
    saveSession(session: PersistedRoomSession): void;
    clearSession(): void;
}
