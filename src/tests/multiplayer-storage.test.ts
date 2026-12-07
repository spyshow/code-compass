import { test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MultiplayerStorage } from '../modules/multiplayer/storage.js';
import type { PersistedRoomSession } from '../modules/multiplayer/types.js';

test('MultiplayerStorage saves, reloads, and caps transcript messages at 500 without touching target repo', () => {
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-repo-'));
  const fakeStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-store-'));

  try {
    const storage = new MultiplayerStorage(fakeRepo, path.join(fakeStoreRoot, 'session.json'));
    const messages = Array.from({ length: 520 }, (_, i) => ({
      id: `msg-${i}`,
      kind: 'chat' as const,
      authorId: 'host-1',
      authorName: 'Host',
      authorRole: 'host' as const,
      content: `Message ${i}`,
      createdAt: new Date(1700000000000 + i * 1000).toISOString()
    }));

    const session: PersistedRoomSession = {
      roomId: 'room-abc',
      workspacePath: fakeRepo,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      settings: {
        requireHostApproval: true,
        allowViewerChat: false,
        maxParticipants: 10
      },
      messages
    };

    storage.saveSession(session);

    // Target repo remains untouched
    assert.deepStrictEqual(fs.readdirSync(fakeRepo), []);

    const loaded = storage.loadSession();
    assert.ok(loaded);
    assert.strictEqual(loaded.roomId, 'room-abc');
    assert.strictEqual(loaded.messages.length, 500);
    assert.strictEqual(loaded.messages[0].id, 'msg-20');
    assert.strictEqual(loaded.messages[499].id, 'msg-519');

    storage.clearSession();
    assert.strictEqual(storage.loadSession(), null);
  } finally {
    fs.rmSync(fakeRepo, { recursive: true, force: true });
    fs.rmSync(fakeStoreRoot, { recursive: true, force: true });
  }
});
