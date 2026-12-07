import * as fs from 'fs';
import * as path from 'path';
import { getPluginWorkspaceStorageDir } from '../workspace.js';
const MAX_PERSISTED_MESSAGES = 500;
/**
 * Persists multiplayer room transcripts strictly inside the plugin's isolated
 * storage folder (~/.gemini/antigravity-toolkit/workspaces/<slug>_<hash>/multiplayer/session.json),
 * never writing files inside the user's target repository.
 */
export class MultiplayerStorage {
    sessionPath;
    constructor(workspacePath, customSessionPath) {
        if (customSessionPath) {
            this.sessionPath = customSessionPath;
        }
        else {
            const wsDir = getPluginWorkspaceStorageDir(workspacePath);
            this.sessionPath = path.join(wsDir, 'multiplayer', 'session.json');
        }
    }
    getSessionPath() {
        return this.sessionPath;
    }
    loadSession() {
        if (!fs.existsSync(this.sessionPath)) {
            return null;
        }
        try {
            const raw = fs.readFileSync(this.sessionPath, 'utf-8');
            return JSON.parse(raw);
        }
        catch {
            return null;
        }
    }
    saveSession(session) {
        fs.mkdirSync(path.dirname(this.sessionPath), { recursive: true });
        const capped = {
            ...session,
            updatedAt: new Date().toISOString(),
            messages: Array.isArray(session.messages)
                ? session.messages.slice(-MAX_PERSISTED_MESSAGES)
                : []
        };
        fs.writeFileSync(this.sessionPath, JSON.stringify(capped, null, 2), 'utf-8');
    }
    clearSession() {
        if (fs.existsSync(this.sessionPath)) {
            fs.rmSync(this.sessionPath, { force: true });
        }
    }
}
