import { test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RoomService, RoomError } from '../modules/multiplayer/room-service.js';
import { MultiplayerStorage } from '../modules/multiplayer/storage.js';
import type { WsServerEvent } from '../modules/multiplayer/types.js';

function createTempRoomSetup(requireHostApproval = true, passcode?: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-room-'));
  const storage = new MultiplayerStorage(tmpDir, path.join(tmpDir, 'session.json'));
  const dispatched: Array<{ authorName: string; prompt: string }> = [];
  const events: WsServerEvent[] = [];
  const kicked: Array<{ participantId: string; sessionToken: string; code: number; reason: string }> = [];

  const room = new RoomService({
    workspacePath: tmpDir,
    storage,
    onDispatchPrompt: async (req) => {
      dispatched.push({ authorName: req.authorName, prompt: req.prompt });
    }
  });

  room.onEvent((ev) => events.push(ev));
  room.onKick((info) => kicked.push(info));

  const hostInfo = room.startRoom({
    hostName: 'Jihad',
    requireHostApproval,
    passcode
  });

  return {
    tmpDir,
    room,
    hostInfo,
    dispatched,
    events,
    kicked,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
  };
}

test('RoomService generates dual 32-byte tokens, enforces passcode, and assigns editor/viewer roles', () => {
  const ctx = createTempRoomSetup(true, 'secret123');
  try {
    assert.strictEqual(ctx.hostInfo.active, true);
    assert.strictEqual(ctx.hostInfo.editToken.length, 64);
    assert.strictEqual(ctx.hostInfo.viewToken.length, 64);
    assert.notStrictEqual(ctx.hostInfo.editToken, ctx.hostInfo.viewToken);
    assert.strictEqual(ctx.hostInfo.snapshot.settings.requireHostApproval, true);
    assert.strictEqual(ctx.hostInfo.snapshot.settings.hasPasscode, true);

    // Wrong passcode rejected
    assert.throws(
      () => ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alice', passcode: 'wrong' }, 'ip-1'),
      (err: any) => err instanceof RoomError && err.statusCode === 401
    );

    // Join as editor
    const alice = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alice', passcode: 'secret123' }, 'ip-1');
    assert.strictEqual(alice.participant.role, 'editor');
    assert.ok(alice.sessionToken.length >= 32);

    // Join as viewer
    const bob = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: 'Bob', passcode: 'secret123' }, 'ip-2');
    assert.strictEqual(bob.participant.role, 'viewer');

    assert.strictEqual(ctx.room.getSnapshot().participants.length, 3);
  } finally {
    ctx.cleanup();
  }
});

test('RoomService throttles failed joins and enforces maxParticipants cap of 10', () => {
  const ctx = createTempRoomSetup(true);
  try {
    for (let i = 0; i < 5; i++) {
      assert.throws(
        () => ctx.room.joinRoom({ inviteToken: 'bad-token', displayName: 'Mallory' }, 'attacker-ip'),
        (err: any) => err instanceof RoomError && err.statusCode === 401
      );
    }

    assert.throws(
      () => ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Mallory' }, 'attacker-ip'),
      (err: any) => err instanceof RoomError && err.statusCode === 429
    );

    // Host is participant #1; join 9 more guests (total 10)
    for (let i = 0; i < 9; i++) {
      ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: `Guest${i}` }, `ip-${i}`);
    }

    assert.throws(
      () => ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: 'Overflow' }, 'ip-overflow'),
      (err: any) => err instanceof RoomError && err.statusCode === 403
    );
  } finally {
    ctx.cleanup();
  }
});

test('RoomService queues editor prompts when Host Approval is ON, dispatches on approve, skips on reject, and blocks viewers', async () => {
  const ctx = createTempRoomSetup(true);
  try {
    const alice = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alice' });
    const bob = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: 'Bob' });

    // Viewer cannot submit AI prompts
    await assert.rejects(
      () => ctx.room.handleClientEvent(bob.sessionToken, { type: 'prompt:submit', payload: { prompt: 'hack' } }),
      (err: any) => err instanceof RoomError && err.statusCode === 403
    );

    // Viewer cannot chat when allowViewerChat is false
    await assert.rejects(
      () => ctx.room.handleClientEvent(bob.sessionToken, { type: 'chat:send', payload: { content: 'hi' } }),
      (err: any) => err instanceof RoomError && err.statusCode === 403
    );

    // Editor prompt queued for Host approval
    await ctx.room.handleClientEvent(alice.sessionToken, {
      type: 'prompt:submit',
      payload: { prompt: 'Add unit tests for auth' }
    });
    assert.strictEqual(ctx.dispatched.length, 0);
    assert.strictEqual(ctx.room.getSnapshot().pendingPrompts.length, 1);

    const pendingId = ctx.room.getSnapshot().pendingPrompts[0].id;
    await ctx.room.approvePrompt(pendingId);
    assert.strictEqual(ctx.dispatched.length, 1);
    assert.strictEqual(ctx.dispatched[0].prompt, 'Add unit tests for auth');
    assert.strictEqual(ctx.room.getSnapshot().pendingPrompts.length, 0);

    // Queue another and reject
    await ctx.room.handleClientEvent(alice.sessionToken, {
      type: 'prompt:submit',
      payload: { prompt: 'Delete database' }
    });
    const pendingId2 = ctx.room.getSnapshot().pendingPrompts[0].id;
    ctx.room.rejectPrompt(pendingId2, 'Too risky');
    assert.strictEqual(ctx.dispatched.length, 1);
    assert.strictEqual(ctx.room.getSnapshot().pendingPrompts.length, 0);

    // Flip Host Approval OFF -> dispatches immediately
    ctx.room.updateSettings({ requireHostApproval: false });
    await ctx.room.handleClientEvent(alice.sessionToken, {
      type: 'prompt:submit',
      payload: { prompt: 'Run linter' }
    });
    assert.strictEqual(ctx.dispatched.length, 2);
    assert.strictEqual(ctx.dispatched[1].prompt, 'Run linter');
  } finally {
    ctx.cleanup();
  }
});

test('RoomService supports role changes, kicking with 4003, token rotation without dropping members, and rate limiting', async () => {
  const ctx = createTempRoomSetup(true);
  try {
    const alice = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alice' });
    const bob = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: 'Bob' });

    // Promote Bob to editor
    ctx.room.setParticipantRole(bob.participant.id, 'editor');
    assert.strictEqual(ctx.room.authenticateSession(bob.sessionToken)?.role, 'editor');

    // Rotate invite tokens: old tokens fail for new joins, existing sessions stay valid
    const rotated = ctx.room.rotateInviteTokens();
    assert.notStrictEqual(rotated.editToken, ctx.hostInfo.editToken);
    assert.notStrictEqual(rotated.viewToken, ctx.hostInfo.viewToken);
    assert.throws(
      () => ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Late' }),
      (err: any) => err instanceof RoomError && err.statusCode === 401
    );
    assert.ok(ctx.room.authenticateSession(alice.sessionToken));

    // Kick Alice -> triggers 4003 & invalidates sessionToken
    ctx.room.kickParticipant(alice.participant.id);
    assert.strictEqual(ctx.room.authenticateSession(alice.sessionToken), null);
    assert.strictEqual(ctx.kicked.length, 1);
    assert.strictEqual(ctx.kicked[0].code, 4003);

    // Rate limit (>10 events within 5s)
    for (let i = 0; i < 10; i++) {
      await ctx.room.handleClientEvent(bob.sessionToken, { type: 'chat:send', payload: { content: `msg ${i}` } });
    }
    await assert.rejects(
      () => ctx.room.handleClientEvent(bob.sessionToken, { type: 'chat:send', payload: { content: 'spam' } }),
      (err: any) => err instanceof RoomError && err.statusCode === 429
    );

    ctx.room.stopRoom('Host ended session');
    assert.strictEqual(ctx.room.getSnapshot().active, false);
    assert.ok(ctx.events.some((e) => e.type === 'room:closed'));
  } finally {
    ctx.cleanup();
  }
});

test('RoomService deduplicates rejoining guests and removes participants cleanly on leaveRoom', async () => {
  const ctx = createTempRoomSetup(true);
  try {
    // 1. Alex joins, disconnects, and rejoins as 'alex' (case-insensitive)
    const first = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alex' }, 'ip-alex-1');
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 2);

    ctx.room.setParticipantConnected(first.sessionToken, false);
    const rejoined = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'alex' }, 'ip-alex-2');

    assert.strictEqual(ctx.room.getSnapshot().participants.length, 2);
    assert.strictEqual(rejoined.participantId, first.participantId);
    assert.notStrictEqual(rejoined.sessionToken, first.sessionToken);
    assert.strictEqual(ctx.room.authenticateSession(first.sessionToken), null);

    // Late disconnect callback on old token must not mark rejoined Alex offline
    ctx.room.setParticipantConnected(first.sessionToken, false);
    assert.strictEqual(ctx.room.authenticateSession(rejoined.sessionToken)?.connected, true);

    // 2. Rejoining from same non-default clientKey while still connected also deduplicates
    const sameClientRejoin = ctx.room.joinRoom(
      { inviteToken: ctx.hostInfo.editToken, displayName: 'Alex' },
      'ip-alex-2'
    );
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 2);
    assert.strictEqual(sameClientRejoin.participantId, first.participantId);
    assert.strictEqual(ctx.room.authenticateSession(rejoined.sessionToken), null);

    // 3. Rejoining an offline participant still succeeds when room is at maxParticipants (10)
    for (let i = 0; i < 8; i++) {
      ctx.room.joinRoom({ inviteToken: ctx.hostInfo.viewToken, displayName: `Guest${i}` }, `ip-fill-${i}`);
    }
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 10);

    ctx.room.setParticipantConnected(sameClientRejoin.sessionToken, false);
    const fullRoomRejoin = ctx.room.joinRoom(
      { inviteToken: ctx.hostInfo.editToken, displayName: 'Alex' },
      'ip-alex-3'
    );
    assert.strictEqual(fullRoomRejoin.participantId, first.participantId);
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 10);

    // 4. leaveRoom removes participant, invalidates token, and resolves pending prompts
    await ctx.room.handleClientEvent(fullRoomRejoin.sessionToken, {
      type: 'prompt:submit',
      payload: { prompt: 'Pending prompt before leaving' }
    });
    assert.strictEqual(ctx.room.getSnapshot().pendingPrompts.length, 1);

    const left = ctx.room.leaveRoom(fullRoomRejoin.sessionToken);
    assert.strictEqual(left, true);
    assert.strictEqual(ctx.room.authenticateSession(fullRoomRejoin.sessionToken), null);
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 9);
    assert.strictEqual(ctx.room.getSnapshot().pendingPrompts.length, 0);
    assert.ok(
      ctx.events.some(
        (e) => e.type === 'prompt:resolved' && e.payload.status === 'rejected' && e.payload.reason === 'Participant left'
      )
    );

    // Joining again after leaving creates a single clean entry (bringing total back to 10)
    const afterLeave = ctx.room.joinRoom({ inviteToken: ctx.hostInfo.editToken, displayName: 'Alex' }, 'ip-alex-4');
    assert.strictEqual(ctx.room.getSnapshot().participants.length, 10);
    assert.notStrictEqual(afterLeave.participantId, first.participantId);
  } finally {
    ctx.cleanup();
  }
});
