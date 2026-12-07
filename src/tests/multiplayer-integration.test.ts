import { test } from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { GuestServer } from '../modules/multiplayer/guest-server.js';
import { MultiplayerModule } from '../modules/multiplayer/index.js';
import { ModuleRegistry } from '../modules/registry.js';
import { RoomService } from '../modules/multiplayer/room-service.js';
import { MultiplayerStorage } from '../modules/multiplayer/storage.js';
import { WorkspaceReader } from '../modules/multiplayer/workspace-reader.js';
import { WS_GUID, decodeWsFrames } from '../modules/multiplayer/ws-server.js';

function createMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const extLenBytes = len >= 126 ? 2 : 0;
  const header = Buffer.alloc(2 + extLenBytes + 4);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = 0x80 | (len >= 126 ? 126 : len);
  if (extLenBytes === 2) header.writeUInt16BE(len, 2);
  const maskOffset = 2 + extLenBytes;
  const mask = crypto.randomBytes(4);
  mask.copy(header, maskOffset);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

class SimpleTestWsClient {
  private socket: net.Socket;
  private buf: Buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private events: any[] = [];
  private waiters: Array<(ev: any) => void> = [];

  constructor(port: number, sessionToken: string) {
    this.socket = net.connect(port, '127.0.0.1');
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk: Buffer) => this.handleData(chunk, sessionToken));
    this.sessionToken = sessionToken;
  }

  private sessionToken: string;

  async connect(): Promise<void> {
    const key = crypto.randomBytes(16).toString('base64');
    const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const req =
      `GET /room/ws?session=${encodeURIComponent(this.sessionToken)} HTTP/1.1\r\n` +
      `Host: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;

    return new Promise((resolve, reject) => {
      const checkOpen = () => this.socket.write(req);
      if (!this.socket.connecting) checkOpen();
      else this.socket.once('connect', checkOpen);

      const timer = setTimeout(() => reject(new Error('WS connect timeout')), 2000);
      this.onHandshake = (headers: string) => {
        clearTimeout(timer);
        if (!headers.includes('101 Switching Protocols') || !headers.includes(expected)) {
          reject(new Error('Invalid WS handshake: ' + headers));
        } else {
          resolve();
        }
      };
    });
  }

  private onHandshake?: (headers: string) => void;

  sendJson(obj: unknown): void {
    this.socket.write(createMaskedFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  async nextEvent(predicate?: (ev: any) => boolean, timeoutMs = 2000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = predicate ? this.events.findIndex(predicate) : 0;
      if (this.events.length > 0 && idx >= 0) {
        return this.events.splice(idx, 1)[0];
      }
      const ev = await new Promise<any>((resolve, reject) => {
        const remaining = Math.max(20, deadline - Date.now());
        const timer = setTimeout(() => {
          const wIdx = this.waiters.indexOf(onEv);
          if (wIdx >= 0) this.waiters.splice(wIdx, 1);
          reject(new Error('Timed out waiting for WS event'));
        }, remaining);
        const onEv = (e: any) => {
          clearTimeout(timer);
          resolve(e);
        };
        this.waiters.push(onEv);
      });
      if (!predicate || predicate(ev)) return ev;
    }
    throw new Error('Timed out waiting for matching WS event');
  }

  destroy(): void {
    this.socket.destroy();
  }

  private handleData(chunk: Buffer, _tok: string): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (!this.handshakeDone) {
      const idx = this.buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const headers = this.buf.subarray(0, idx).toString('utf8');
      this.buf = this.buf.subarray(idx + 4);
      this.handshakeDone = true;
      this.onHandshake?.(headers);
    }
    if (this.buf.length > 0) {
      const parsed = decodeWsFrames(this.buf, 256 * 1024, false);
      this.buf = parsed.remaining;
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x1) {
          const ev = JSON.parse(frame.payload.toString('utf8'));
          const w = this.waiters.shift();
          if (w) w(ev);
          else this.events.push(ev);
        } else if (frame.opcode === 0x8) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
          const ev = { type: '__ws_close', payload: { code } };
          const w = this.waiters.shift();
          if (w) w(ev);
          else this.events.push(ev);
        }
      }
    }
  }
}

test('GuestServer isolates host routes (404), enforces auth/file security, and relays real-time WS chat + approvals', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-int-repo-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-int-store-'));
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const hello = "world";\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=topsecret\n', 'utf-8');

  const storage = new MultiplayerStorage(repoDir, path.join(storeDir, 'session.json'));
  const dispatched: string[] = [];

  const roomService = new RoomService({
    workspacePath: repoDir,
    storage,
    onDispatchPrompt: async (req) => {
      dispatched.push(req.prompt);
      roomService.postAgentUpdate(`Handled: ${req.prompt}`, 'idle');
    }
  });

  const workspaceReader = new WorkspaceReader(repoDir);
  const guestServer = new GuestServer({
    roomService,
    workspaceReader,
    getCompassContext: async () => ({
      prompts: [{ id: 'p1', title: 'Review', category: 'Code', description: 'desc', template: 'tmpl' }],
      roadmapFeatures: [],
      ideationFindings: []
    })
  });

  const hostInfo = roomService.startRoom({ hostName: 'Host', requireHostApproval: true });
  const port = await guestServer.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  let wsClient: SimpleTestWsClient | null = null;

  try {
    // 1. Host-only endpoints MUST return 404 on GuestServer
    for (const hostRoute of ['/api/ai/settings', '/_sidecar/send-message', '/api/clipboard', '/api/workspace', '/api/prompts']) {
      const res = await fetch(baseUrl + hostRoute);
      assert.strictEqual(res.status, 404, `Expected 404 on guest port for ${hostRoute}`);
    }

    // 2. Unauthenticated /room/snapshot MUST return 401
    const unauthRes = await fetch(baseUrl + '/room/snapshot');
    assert.strictEqual(unauthRes.status, 401);

    // 3. Join as editor
    const joinRes = await fetch(baseUrl + '/room/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteToken: hostInfo.editToken, displayName: 'Alice' })
    });
    assert.strictEqual(joinRes.status, 200);
    const joined = (await joinRes.json()) as any;
    assert.ok(joined.sessionToken);
    assert.strictEqual(joined.role, 'editor');

    // 4. Safe read-only files & security blocks
    const authHeaders = { Authorization: `Bearer ${joined.sessionToken}` };
    const filesRes = await fetch(baseUrl + '/room/files', { headers: authHeaders });
    assert.strictEqual(filesRes.status, 200);
    const filesJson = (await filesRes.json()) as any;
    assert.ok(filesJson.files.some((f: any) => f.path === 'index.ts'));
    assert.ok(!filesJson.files.some((f: any) => f.path === '.env'));

    const okFileRes = await fetch(baseUrl + '/room/file?path=index.ts', { headers: authHeaders });
    assert.strictEqual(okFileRes.status, 200);
    const okFileJson = (await okFileRes.json()) as any;
    assert.ok(okFileJson.content.includes('hello'));

    const blockedEnv = await fetch(baseUrl + '/room/file?path=.env', { headers: authHeaders });
    assert.strictEqual(blockedEnv.status, 403);

    const blockedTrav = await fetch(baseUrl + '/room/file?path=../package.json', { headers: authHeaders });
    assert.strictEqual(blockedTrav.status, 403);

    // 5. Real WebSocket connect, chat, prompt queue & host approval
    wsClient = new SimpleTestWsClient(port, joined.sessionToken);
    await wsClient.connect();

    const snapEv = await wsClient.nextEvent((e) => e.type === 'room:snapshot');
    assert.strictEqual(snapEv.payload.active, true);

    wsClient.sendJson({ type: 'chat:send', payload: { content: 'Hey team!' } });
    const chatEv = await wsClient.nextEvent(
      (e) => e.type === 'message:new' && e.payload.message.content === 'Hey team!'
    );
    assert.strictEqual(chatEv.payload.message.authorName, 'Alice');

    wsClient.sendJson({ type: 'prompt:submit', payload: { prompt: 'Explain index.ts' } });
    const queuedEv = await wsClient.nextEvent((e) => e.type === 'prompt:queued');
    const promptId = queuedEv.payload.pending.id;
    assert.strictEqual(dispatched.length, 0);

    await roomService.approvePrompt(promptId);
    const resolvedEv = await wsClient.nextEvent((e) => e.type === 'prompt:resolved');
    assert.strictEqual(resolvedEv.payload.status, 'approved');

    const agentOutEv = await wsClient.nextEvent((e) => e.type === 'agent:output');
    assert.strictEqual(agentOutEv.payload.message.content, 'Handled: Explain index.ts');
    assert.strictEqual(dispatched.length, 1);

    // 6. Stop closes sockets cleanly with room:closed
    roomService.stopRoom('Session ended');
    const closedEv = await wsClient.nextEvent((e) => e.type === 'room:closed');
    assert.strictEqual(closedEv.payload.reason, 'Session ended');
  } finally {
    wsClient?.destroy();
    await guestServer.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('ModuleRegistry exposes 28 tools and MultiplayerModule handles MCP tools and Host HTTP routes', async () => {
  const registry = new ModuleRegistry();
  const tools = registry.getAllTools();
  assert.strictEqual(tools.length, 28);
  for (const expected of [
    'multiplayer_status',
    'multiplayer_start',
    'multiplayer_stop',
    'multiplayer_get_messages',
    'multiplayer_post_update'
  ]) {
    assert.ok(tools.some((t) => t.name === expected), `Missing MCP tool ${expected}`);
  }

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-mp-mod-repo-'));
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf-8');
  const mod = new MultiplayerModule({
    defaultGuestPort: 0,
    agentBridgeDeps: {
      isAgentAvailable: () => false,
      isGeminiConfigured: () => false
    }
  });

  try {
    const startRes = await mod.handleToolCall('multiplayer_start', {
      workspacePath: repoDir,
      port: 0,
      hostName: 'HostDev'
    });
    assert.strictEqual(startRes.isError, undefined);
    const started = JSON.parse(startRes.content[0].text);
    assert.strictEqual(started.active, true);
    assert.ok(started.guestPort > 0);
    assert.ok(started.editInviteUrl.includes('?token='));

    const postRes = await mod.handleToolCall('multiplayer_post_update', {
      message: 'Implemented auth guard',
      agentStatus: 'idle'
    });
    assert.strictEqual(postRes.isError, undefined);

    const msgRes = await mod.handleToolCall('multiplayer_get_messages', { limit: 10 });
    const msgJson = JSON.parse(msgRes.content[0].text);
    assert.strictEqual(msgJson.active, true);
    assert.ok(msgJson.messages.some((m: any) => m.content === 'Implemented auth guard'));

    // Verify Host HTTP /api/multiplayer/status route
    let statusCode = 0;
    let rawBody = '';
    const fakeReq: any = { method: 'GET', on: () => {} };
    const fakeRes: any = {
      writeHead(code: number) {
        statusCode = code;
      },
      end(body: string) {
        rawBody = body;
      }
    };
    const handled = await mod.handleHttpRequest(
      new URL('http://127.0.0.1:4321/api/multiplayer/status'),
      fakeReq,
      fakeRes
    );
    assert.strictEqual(handled, true);
    assert.strictEqual(statusCode, 200);
    assert.strictEqual(JSON.parse(rawBody).active, true);

    const stopRes = await mod.handleToolCall('multiplayer_stop', {});
    assert.strictEqual(JSON.parse(stopRes.content[0].text).stopped, true);
  } finally {
    await mod.stopSession();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
