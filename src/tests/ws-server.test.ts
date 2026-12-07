import { test } from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import {
  WS_GUID,
  MAX_WS_PAYLOAD_BYTES,
  encodeWsFrame,
  decodeWsFrames,
  WsServer,
  type WsClient
} from '../modules/multiplayer/ws-server.js';

function createMaskedClientFrame(
  opcode: number,
  payload: Buffer = Buffer.alloc(0),
  options?: { fin?: boolean; rsv?: number; masked?: boolean; force64Bit?: boolean }
): Buffer {
  const fin = options?.fin ?? true;
  const rsv = options?.rsv ?? 0;
  const masked = options?.masked ?? true;
  const len = payload.length;

  let extLenBytes = 0;
  let lenByte = len;
  if (options?.force64Bit || len >= 65536) {
    extLenBytes = 8;
    lenByte = 127;
  } else if (len >= 126) {
    extLenBytes = 2;
    lenByte = 126;
  }

  const maskBytes = masked ? 4 : 0;
  const header = Buffer.alloc(2 + extLenBytes + maskBytes);
  header[0] = (fin ? 0x80 : 0x00) | (rsv & 0x70) | (opcode & 0x0f);
  header[1] = (masked ? 0x80 : 0x00) | lenByte;

  if (extLenBytes === 2) {
    header.writeUInt16BE(len, 2);
  } else if (extLenBytes === 8) {
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return Buffer.concat([header, payload]);
  }

  const maskOffset = 2 + extLenBytes;
  const maskKey = crypto.randomBytes(4);
  maskKey.copy(header, maskOffset);

  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedPayload[i] = payload[i] ^ maskKey[i & 3];
  }

  return Buffer.concat([header, maskedPayload]);
}

async function listenServer(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected AddressInfo'));
        return;
      }
      resolve(addr.port);
    });
  });
}

async function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

class RawWsTestClient {
  readonly socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private handshakeResolve?: (res: { headersRaw: string; accept: string }) => void;
  private handshakeReject?: (err: Error) => void;
  private closeResolve?: () => void;
  private frameQueue: Array<{ fin: boolean; opcode: number; payload: Buffer }> = [];
  private frameWaiters: Array<(frame: { fin: boolean; opcode: number; payload: Buffer }) => void> = [];
  closed = false;

  constructor(port: number) {
    this.socket = net.connect(port, '127.0.0.1');
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk: Buffer) => this.onData(chunk));
    this.socket.on('error', () => {
      this.closed = true;
      this.closeResolve?.();
    });
    this.socket.on('close', () => {
      this.closed = true;
      this.closeResolve?.();
    });
  }

  async connect(path = '/ws', initialFrame?: Buffer): Promise<{ headersRaw: string; accept: string }> {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

    const reqStr =
      `GET ${path} HTTP/1.1\r\n` +
      `Host: 127.0.0.1\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\n` +
      `Sec-WebSocket-Version: 13\r\n` +
      `\r\n`;

    return new Promise((resolve, reject) => {
      this.handshakeResolve = (res) => {
        assert.strictEqual(res.accept, expectedAccept);
        resolve(res);
      };
      this.handshakeReject = reject;

      const sendHandshake = () => {
        const reqBuf = Buffer.from(reqStr, 'utf8');
        this.socket.write(initialFrame ? Buffer.concat([reqBuf, initialFrame]) : reqBuf);
      };

      if (!this.socket.connecting) {
        sendHandshake();
      } else {
        this.socket.once('connect', sendHandshake);
      }
    });
  }

  sendRaw(buf: Buffer): void {
    if (!this.socket.destroyed) {
      this.socket.write(buf);
    }
  }

  sendText(text: string): void {
    this.sendRaw(createMaskedClientFrame(0x1, Buffer.from(text, 'utf8')));
  }

  sendPing(payload: Buffer = Buffer.alloc(0)): void {
    this.sendRaw(createMaskedClientFrame(0x9, payload));
  }

  sendPong(payload: Buffer = Buffer.alloc(0)): void {
    this.sendRaw(createMaskedClientFrame(0xA, payload));
  }

  sendClose(code = 1000, reason = ''): void {
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendRaw(createMaskedClientFrame(0x8, payload));
  }

  async nextFrame(timeoutMs = 2000): Promise<{ fin: boolean; opcode: number; payload: Buffer }> {
    const queued = this.frameQueue.shift();
    if (queued) {
      return queued;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.frameWaiters.indexOf(onFrame);
        if (idx >= 0) this.frameWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
      }, timeoutMs);

      const onFrame = (frame: { fin: boolean; opcode: number; payload: Buffer }) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.frameWaiters.push(onFrame);
    });
  }

  async waitForClose(timeoutMs = 2000): Promise<void> {
    if (this.closed) return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), timeoutMs);
      this.closeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  destroy(): void {
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    if (!this.handshakeDone) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const headersRaw = this.buffer.subarray(0, headerEnd).toString('utf8');
      this.buffer = this.buffer.subarray(headerEnd + 4);
      this.handshakeDone = true;

      if (!headersRaw.startsWith('HTTP/1.1 101')) {
        this.handshakeReject?.(new Error(`Unexpected handshake status: ${headersRaw.split('\r\n')[0]}`));
        return;
      }

      const match = headersRaw.match(/Sec-WebSocket-Accept:\s*([^\r\n]+)/i);
      const accept = match ? match[1].trim() : '';
      this.handshakeResolve?.({ headersRaw, accept });
    }

    if (this.buffer.length > 0) {
      const decoded = decodeWsFrames(this.buffer, MAX_WS_PAYLOAD_BYTES * 2, false);
      this.buffer = decoded.remaining;
      for (const frame of decoded.frames) {
        const waiter = this.frameWaiters.shift();
        if (waiter) {
          waiter({ fin: frame.fin, opcode: frame.opcode, payload: frame.payload });
        } else {
          this.frameQueue.push({ fin: frame.fin, opcode: frame.opcode, payload: frame.payload });
        }
      }
    }
  }
}

test('Codec encodes and decodes 7-bit, 16-bit, and 64-bit frames cleanly', () => {
  const sizes = [0, 5, 125, 126, 1024, 65535, 65536, 70000];

  for (const size of sizes) {
    const payload = crypto.randomBytes(size);

    // Server unmasked roundtrip
    const encoded = encodeWsFrame(0x1, payload);
    if (size < 126) {
      assert.strictEqual(encoded.length, 2 + size);
    } else if (size <= 65535) {
      assert.strictEqual(encoded.length, 4 + size);
      assert.strictEqual(encoded[1] & 0x7f, 126);
    } else {
      assert.strictEqual(encoded.length, 10 + size);
      assert.strictEqual(encoded[1] & 0x7f, 127);
    }

    const decodedUnmasked = decodeWsFrames(encoded, MAX_WS_PAYLOAD_BYTES, false);
    assert.strictEqual(decodedUnmasked.errorCode, undefined);
    assert.strictEqual(decodedUnmasked.remaining.length, 0);
    assert.strictEqual(decodedUnmasked.frames.length, 1);
    assert.strictEqual(decodedUnmasked.frames[0].fin, true);
    assert.strictEqual(decodedUnmasked.frames[0].opcode, 0x1);
    assert.strictEqual(decodedUnmasked.frames[0].masked, false);
    assert.ok(decodedUnmasked.frames[0].payload.equals(payload));

    // Client masked roundtrip
    const maskedFrame = createMaskedClientFrame(0x1, payload);
    const decodedMasked = decodeWsFrames(maskedFrame, MAX_WS_PAYLOAD_BYTES, true);
    assert.strictEqual(decodedMasked.errorCode, undefined);
    assert.strictEqual(decodedMasked.remaining.length, 0);
    assert.strictEqual(decodedMasked.frames.length, 1);
    assert.strictEqual(decodedMasked.frames[0].masked, true);
    assert.ok(decodedMasked.frames[0].payload.equals(payload));
  }
});

test('Codec handles fragmented chunk delivery and rejects protocol/size violations', () => {
  const payload = Buffer.from('Hello segmented WebSocket!', 'utf8');
  const frame = createMaskedClientFrame(0x1, payload);

  // Split mid-header and mid-payload
  const part1 = frame.subarray(0, 3);
  const part2 = frame.subarray(3, 12);
  const part3 = frame.subarray(12);

  const res1 = decodeWsFrames(part1, MAX_WS_PAYLOAD_BYTES, true);
  assert.strictEqual(res1.frames.length, 0);
  assert.strictEqual(res1.errorCode, undefined);
  assert.strictEqual(res1.remaining.length, 3);

  const res2 = decodeWsFrames(Buffer.concat([res1.remaining, part2]), MAX_WS_PAYLOAD_BYTES, true);
  assert.strictEqual(res2.frames.length, 0);
  assert.strictEqual(res2.errorCode, undefined);

  const res3 = decodeWsFrames(Buffer.concat([res2.remaining, part3]), MAX_WS_PAYLOAD_BYTES, true);
  assert.strictEqual(res3.errorCode, undefined);
  assert.strictEqual(res3.frames.length, 1);
  assert.strictEqual(res3.frames[0].payload.toString('utf8'), 'Hello segmented WebSocket!');

  // Unmasked client frame rejected with 1002
  const unmasked = createMaskedClientFrame(0x1, Buffer.from('nope'), { masked: false });
  assert.strictEqual(decodeWsFrames(unmasked, MAX_WS_PAYLOAD_BYTES, true).errorCode, 1002);

  // Reserved bits set rejected with 1002
  const rsvFrame = createMaskedClientFrame(0x1, Buffer.from('rsv'), { rsv: 0x40 });
  assert.strictEqual(decodeWsFrames(rsvFrame, MAX_WS_PAYLOAD_BYTES, true).errorCode, 1002);

  // Fragmented control frame rejected with 1002
  const fragPing = createMaskedClientFrame(0x9, Buffer.from('p'), { fin: false });
  assert.strictEqual(decodeWsFrames(fragPing, MAX_WS_PAYLOAD_BYTES, true).errorCode, 1002);

  // Oversized control frame (> 125 bytes) rejected with 1002
  const bigPing = createMaskedClientFrame(0x9, Buffer.alloc(126, 0x61));
  assert.strictEqual(decodeWsFrames(bigPing, MAX_WS_PAYLOAD_BYTES, true).errorCode, 1002);

  // Oversized payload rejected with 1009 (even with small maxPayloadBytes and 64-bit header)
  const oversized = createMaskedClientFrame(0x1, Buffer.alloc(1024, 0x41));
  assert.strictEqual(decodeWsFrames(oversized, 512, true).errorCode, 1009);

  const oversized64 = createMaskedClientFrame(0x1, Buffer.alloc(65536, 0x42), { force64Bit: true });
  assert.strictEqual(decodeWsFrames(oversized64, 1024, true).errorCode, 1009);
});

test('WsServer upgrades connections, reassembles fragmented frames, broadcasts JSON, handles Ping/Pong and Close', async () => {
  const wsServer = new WsServer<{ userId: string }>({ heartbeatIntervalMs: 60000 });
  const receivedMessages: Array<{ clientId: string; text: string }> = [];
  const closedEvents: Array<{ clientId: string; code: number; reason: string }> = [];

  const httpServer = http.createServer();
  httpServer.on('upgrade', (req, socket, head) => {
    const userId = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('user') || 'anon';
    wsServer.handleUpgrade(req, socket as net.Socket, head, { userId }, (client: WsClient<{ userId: string }>) => {
      client.onMessage((text) => {
        receivedMessages.push({ clientId: client.id, text });
        wsServer.broadcastJson({ from: client.meta.userId, echo: text });
      });
      client.onClose((code, reason) => {
        closedEvents.push({ clientId: client.id, code, reason });
      });
    });
  });

  const port = await listenServer(httpServer);

  try {
    // Reject invalid upgrade request with 400 Bad Request
    await new Promise<void>((resolve, reject) => {
      const badSock = net.connect(port, '127.0.0.1', () => {
        badSock.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: not-ws\r\n\r\n');
      });
      const timer = setTimeout(() => {
        badSock.destroy();
        reject(new Error('Timed out waiting for 400 Bad Request close'));
      }, 2000);
      let response = '';
      badSock.on('data', (chunk) => {
        response += chunk.toString('utf8');
      });
      badSock.on('close', () => {
        clearTimeout(timer);
        try {
          assert.ok(response.startsWith('HTTP/1.1 400 Bad Request'));
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });

    // Connect client 1 with an initial frame piggybacked in `head`
    const initialFrame = createMaskedClientFrame(0x1, Buffer.from('head-msg', 'utf8'));
    const client1 = new RawWsTestClient(port);
    await client1.connect('/ws?user=alice', initialFrame);

    const headBroadcast = await client1.nextFrame();
    assert.strictEqual(headBroadcast.opcode, 0x1);
    assert.deepStrictEqual(JSON.parse(headBroadcast.payload.toString('utf8')), {
      from: 'alice',
      echo: 'head-msg'
    });

    // Connect client 2
    const client2 = new RawWsTestClient(port);
    await client2.connect('/ws?user=bob');
    assert.strictEqual(wsServer.getClients().length, 2);

    // Fragmented masked text message (0x1 fin=false -> Ping interleaved -> 0x0 fin=false -> 0x0 fin=true)
    client1.sendRaw(createMaskedClientFrame(0x1, Buffer.from('Hello '), { fin: false }));
    client1.sendPing(Buffer.from('ping-mid'));
    client1.sendRaw(createMaskedClientFrame(0x0, Buffer.from('World'), { fin: false }));
    client1.sendRaw(createMaskedClientFrame(0x0, Buffer.from('!'), { fin: true }));

    // Client 1 gets Pong for its ping, then broadcast for assembled message
    const pongFrame = await client1.nextFrame();
    assert.strictEqual(pongFrame.opcode, 0xA);
    assert.strictEqual(pongFrame.payload.toString('utf8'), 'ping-mid');

    const c1Broadcast = await client1.nextFrame();
    assert.deepStrictEqual(JSON.parse(c1Broadcast.payload.toString('utf8')), {
      from: 'alice',
      echo: 'Hello World!'
    });

    const c2Broadcast = await client2.nextFrame();
    assert.deepStrictEqual(JSON.parse(c2Broadcast.payload.toString('utf8')), {
      from: 'alice',
      echo: 'Hello World!'
    });

    assert.strictEqual(receivedMessages.length, 2);
    assert.strictEqual(receivedMessages[1].text, 'Hello World!');

    // Clean Close (0x8) from client 1
    client1.sendClose(1000, 'bye');
    const closeReply = await client1.nextFrame();
    assert.strictEqual(closeReply.opcode, 0x8);
    assert.strictEqual(closeReply.payload.readUInt16BE(0), 1000);
    await client1.waitForClose();

    assert.strictEqual(wsServer.getClients().length, 1);
    assert.strictEqual(closedEvents.length, 1);
    assert.strictEqual(closedEvents[0].code, 1000);
    assert.strictEqual(closedEvents[0].reason, 'bye');

    // Predicate broadcast to remaining client
    wsServer.broadcastJson({ onlyBob: true }, (c) => c.meta.userId === 'bob');
    const predFrame = await client2.nextFrame();
    assert.deepStrictEqual(JSON.parse(predFrame.payload.toString('utf8')), { onlyBob: true });

    wsServer.closeAll(1001, 'Server shutting down');
    const c2Close = await client2.nextFrame();
    assert.strictEqual(c2Close.opcode, 0x8);
    assert.strictEqual(c2Close.payload.readUInt16BE(0), 1001);
    await client2.waitForClose();
    assert.strictEqual(wsServer.getClients().length, 0);
  } finally {
    wsServer.closeAll();
    await closeHttpServer(httpServer);
  }
});

test('WsServer rejects unmasked client frames (1002) and oversized payloads (1009) on live socket', async () => {
  const wsServer = new WsServer<{ name: string }>({ heartbeatIntervalMs: 60000, maxPayloadBytes: 64 });
  const httpServer = http.createServer();
  httpServer.on('upgrade', (req, socket, head) => {
    wsServer.handleUpgrade(req, socket as net.Socket, head, { name: 'tester' }, () => {});
  });

  const port = await listenServer(httpServer);

  try {
    // 1. Unmasked frame -> 1002
    const cUnmasked = new RawWsTestClient(port);
    await cUnmasked.connect('/ws');
    cUnmasked.sendRaw(createMaskedClientFrame(0x1, Buffer.from('unmasked'), { masked: false }));
    const errFrame1 = await cUnmasked.nextFrame();
    assert.strictEqual(errFrame1.opcode, 0x8);
    assert.strictEqual(errFrame1.payload.readUInt16BE(0), 1002);
    await cUnmasked.waitForClose();

    // 2. Oversized single frame -> 1009
    const cOversized = new RawWsTestClient(port);
    await cOversized.connect('/ws');
    cOversized.sendRaw(createMaskedClientFrame(0x1, Buffer.alloc(128, 0x61)));
    const errFrame2 = await cOversized.nextFrame();
    assert.strictEqual(errFrame2.opcode, 0x8);
    assert.strictEqual(errFrame2.payload.readUInt16BE(0), 1009);
    await cOversized.waitForClose();

    // 3. Oversized fragmented message -> 1009
    const cOversizedFrag = new RawWsTestClient(port);
    await cOversizedFrag.connect('/ws');
    cOversizedFrag.sendRaw(createMaskedClientFrame(0x1, Buffer.alloc(40, 0x61), { fin: false }));
    cOversizedFrag.sendRaw(createMaskedClientFrame(0x0, Buffer.alloc(40, 0x62), { fin: true }));
    const errFrame3 = await cOversizedFrag.nextFrame();
    assert.strictEqual(errFrame3.opcode, 0x8);
    assert.strictEqual(errFrame3.payload.readUInt16BE(0), 1009);
    await cOversizedFrag.waitForClose();
  } finally {
    wsServer.closeAll();
    await closeHttpServer(httpServer);
  }
});

test('WsServer heartbeat reaps unresponsive clients with 1001 while keeping responsive clients alive', async () => {
  const wsServer = new WsServer<{ id: string }>({ heartbeatIntervalMs: 30 });
  const closedClients: Array<{ id: string; code: number; reason: string }> = [];

  const httpServer = http.createServer();
  httpServer.on('upgrade', (req, socket, head) => {
    const id = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('id') || 'unknown';
    wsServer.handleUpgrade(req, socket as net.Socket, head, { id }, (client) => {
      client.onClose((code, reason) => {
        closedClients.push({ id: client.meta.id, code, reason });
      });
    });
  });

  const port = await listenServer(httpServer);

  let keepPinging = true;
  let responsive: RawWsTestClient | null = null;
  let silent: RawWsTestClient | null = null;
  let pongLoop: Promise<void> | null = null;

  try {
    responsive = new RawWsTestClient(port);
    silent = new RawWsTestClient(port);
    await responsive.connect('/ws?id=responsive');
    await silent.connect('/ws?id=silent');

    // Keep responsive client answering pings
    pongLoop = (async () => {
      while (keepPinging && responsive && !responsive.closed) {
        try {
          const frame = await responsive.nextFrame(200);
          if (frame.opcode === 0x9) {
            responsive.sendPong(frame.payload);
          }
        } catch {
          if (!keepPinging) break;
        }
      }
    })();

    // Silent client ignores pings and should receive 1001 Heartbeat timeout after 3 ticks (~90ms)
    let gotClose1001 = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const frame = await silent.nextFrame(500);
      if (frame.opcode === 0x8) {
        assert.strictEqual(frame.payload.readUInt16BE(0), 1001);
        gotClose1001 = true;
        break;
      }
    }
    assert.ok(gotClose1001, 'Silent client should receive close frame 1001');
    await silent.waitForClose();

    keepPinging = false;
    responsive.destroy();
    await pongLoop;

    const silentClosed = closedClients.find((c) => c.id === 'silent');
    assert.ok(silentClosed);
    assert.strictEqual(silentClosed.code, 1001);
    assert.strictEqual(silentClosed.reason, 'Heartbeat timeout');
  } finally {
    keepPinging = false;
    responsive?.destroy();
    silent?.destroy();
    if (pongLoop) await pongLoop.catch(() => {});
    wsServer.closeAll();
    httpServer.closeAllConnections?.();
    await closeHttpServer(httpServer);
  }
});
