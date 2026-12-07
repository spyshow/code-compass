import * as crypto from 'node:crypto';
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_WS_PAYLOAD_BYTES = 256 * 1024;
/**
 * Encodes a single RFC 6455 server-to-client (unmasked) WebSocket frame.
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
    const len = payload.length;
    let header;
    if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = len;
    }
    else if (len <= 65535) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    }
    else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return len === 0 ? header : Buffer.concat([header, payload]);
}
/**
 * Decodes zero or more RFC 6455 frames from a buffered byte stream.
 */
export function decodeWsFrames(buffer, maxPayloadBytes = MAX_WS_PAYLOAD_BYTES, requireMasked = true) {
    const frames = [];
    let offset = 0;
    while (offset + 2 <= buffer.length) {
        const firstByte = buffer[offset];
        const secondByte = buffer[offset + 1];
        const fin = (firstByte & 0x80) !== 0;
        const rsv = firstByte & 0x70;
        if (rsv !== 0) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
        }
        const opcode = firstByte & 0x0f;
        if ((opcode >= 0x3 && opcode <= 0x7) || opcode >= 0x0b) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
        }
        const masked = (secondByte & 0x80) !== 0;
        if (requireMasked && !masked) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
        }
        const isControl = (opcode & 0x08) !== 0;
        if (isControl && !fin) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
        }
        let payloadLen = secondByte & 0x7f;
        let headerLen = 2;
        if (payloadLen === 126) {
            if (offset + 4 > buffer.length)
                break;
            payloadLen = buffer.readUInt16BE(offset + 2);
            headerLen = 4;
        }
        else if (payloadLen === 127) {
            if (offset + 10 > buffer.length)
                break;
            const bigLen = buffer.readBigUInt64BE(offset + 2);
            if (bigLen > 0x7fffffffffffffffn) {
                return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
            }
            if (bigLen > BigInt(maxPayloadBytes)) {
                return { frames, remaining: buffer.subarray(offset), errorCode: 1009 };
            }
            payloadLen = Number(bigLen);
            headerLen = 10;
        }
        if (isControl && payloadLen > 125) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1002 };
        }
        if (payloadLen > maxPayloadBytes) {
            return { frames, remaining: buffer.subarray(offset), errorCode: 1009 };
        }
        const maskLen = masked ? 4 : 0;
        const totalFrameLen = headerLen + maskLen + payloadLen;
        if (offset + totalFrameLen > buffer.length)
            break;
        const dataOffset = offset + headerLen + maskLen;
        let payload;
        if (masked) {
            const maskOffset = offset + headerLen;
            payload = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) {
                payload[i] = buffer[dataOffset + i] ^ buffer[maskOffset + (i & 3)];
            }
        }
        else {
            payload = Buffer.from(buffer.subarray(dataOffset, dataOffset + payloadLen));
        }
        frames.push({ fin, opcode, masked, payload });
        offset += totalFrameLen;
    }
    const remaining = offset === buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset));
    return { frames, remaining };
}
export class WsClient {
    id;
    meta;
    missedPongs = 0;
    socket;
    maxPayloadBytes;
    closed = false;
    closeSent = false;
    started = false;
    recvBuffer = Buffer.alloc(0);
    fragmentedChunks = null;
    fragmentedBytes = 0;
    messageListeners = [];
    closeListeners = [];
    destroyTimer = null;
    constructor(socket, meta, maxPayloadBytes = MAX_WS_PAYLOAD_BYTES, id = crypto.randomUUID()) {
        this.id = id;
        this.socket = socket;
        this.meta = meta;
        this.maxPayloadBytes = maxPayloadBytes;
    }
    get isClosed() {
        return this.closed;
    }
    onMessage(cb) {
        this.messageListeners.push(cb);
    }
    onClose(cb) {
        this.closeListeners.push(cb);
    }
    sendText(text) {
        if (this.closed || this.socket.destroyed || !this.socket.writable)
            return;
        this.writeRaw(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
    }
    sendJson(data) {
        this.sendText(JSON.stringify(data));
    }
    ping(data = Buffer.alloc(0)) {
        if (this.closed || this.socket.destroyed || !this.socket.writable)
            return;
        const payload = data.length > 125 ? data.subarray(0, 125) : data;
        this.writeRaw(encodeWsFrame(0x9, payload));
    }
    close(code = 1000, reason = '') {
        if (this.closed)
            return;
        if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
            this.closeSent = true;
            const reasonBuf = Buffer.from(reason, 'utf8');
            const maxReasonBytes = Math.min(reasonBuf.length, 123);
            const payload = Buffer.allocUnsafe(2 + maxReasonBytes);
            payload.writeUInt16BE(code, 0);
            if (maxReasonBytes > 0) {
                reasonBuf.copy(payload, 2, 0, maxReasonBytes);
            }
            const closeFrame = encodeWsFrame(0x8, payload);
            this.socket.end(closeFrame);
            // Ensure half-open or unresponsive peers do not leak the underlying socket
            this.destroyTimer = setTimeout(() => {
                if (!this.socket.destroyed) {
                    this.socket.destroy();
                }
            }, 25);
            this.destroyTimer.unref();
        }
        this.markClosed(code, reason);
    }
    /**
     * Attaches socket listeners and processes any bytes already received during HTTP upgrade.
     * Called by WsServer after onConnect has registered client listeners.
     */
    start(head) {
        if (this.started)
            return;
        this.started = true;
        this.socket.on('data', (chunk) => this.handleData(chunk));
        this.socket.on('close', () => {
            if (this.destroyTimer) {
                clearTimeout(this.destroyTimer);
                this.destroyTimer = null;
            }
            this.markClosed(1006, '');
        });
        this.socket.on('error', () => {
            this.markClosed(1006, 'Socket error');
        });
        if (head && head.length > 0) {
            this.handleData(head);
        }
    }
    destroySocket() {
        if (this.destroyTimer) {
            clearTimeout(this.destroyTimer);
            this.destroyTimer = null;
        }
        if (!this.socket.destroyed) {
            this.socket.destroy();
        }
    }
    writeRaw(buf) {
        if (!this.socket.destroyed && this.socket.writable) {
            this.socket.write(buf);
        }
    }
    handleData(chunk) {
        if (this.closed)
            return;
        this.recvBuffer = this.recvBuffer.length === 0 ? chunk : Buffer.concat([this.recvBuffer, chunk]);
        const result = decodeWsFrames(this.recvBuffer, this.maxPayloadBytes, true);
        this.recvBuffer = result.remaining;
        if (result.errorCode !== undefined) {
            this.close(result.errorCode, 'Protocol error');
            return;
        }
        for (const frame of result.frames) {
            if (this.closed)
                break;
            switch (frame.opcode) {
                case 0x9: {
                    this.writeRaw(encodeWsFrame(0x0a, frame.payload));
                    break;
                }
                case 0x0a: {
                    this.missedPongs = 0;
                    break;
                }
                case 0x8: {
                    if (frame.payload.length === 1) {
                        this.close(1002, 'Protocol error');
                        return;
                    }
                    const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
                    const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
                    if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
                        this.closeSent = true;
                        const replyPayload = Buffer.allocUnsafe(2);
                        replyPayload.writeUInt16BE(code, 0);
                        this.socket.end(encodeWsFrame(0x8, replyPayload), () => {
                            this.destroySocket();
                        });
                    }
                    else {
                        this.destroySocket();
                    }
                    this.markClosed(code, reason);
                    return;
                }
                case 0x2: {
                    this.close(1003, 'Binary frames not supported');
                    return;
                }
                case 0x1: {
                    if (this.fragmentedChunks !== null) {
                        this.close(1002, 'Unexpected text frame during fragmentation');
                        return;
                    }
                    if (frame.fin) {
                        this.emitMessage(frame.payload.toString('utf8'));
                    }
                    else {
                        this.fragmentedChunks = [frame.payload];
                        this.fragmentedBytes = frame.payload.length;
                    }
                    break;
                }
                case 0x0: {
                    if (this.fragmentedChunks === null) {
                        this.close(1002, 'Unexpected continuation frame');
                        return;
                    }
                    this.fragmentedBytes += frame.payload.length;
                    if (this.fragmentedBytes > this.maxPayloadBytes) {
                        this.fragmentedChunks = null;
                        this.fragmentedBytes = 0;
                        this.close(1009, 'Payload too large');
                        return;
                    }
                    this.fragmentedChunks.push(frame.payload);
                    if (frame.fin) {
                        const assembled = Buffer.concat(this.fragmentedChunks, this.fragmentedBytes);
                        this.fragmentedChunks = null;
                        this.fragmentedBytes = 0;
                        this.emitMessage(assembled.toString('utf8'));
                    }
                    break;
                }
                default: {
                    this.close(1002, 'Unsupported opcode');
                    return;
                }
            }
        }
    }
    emitMessage(text) {
        for (const cb of this.messageListeners) {
            cb(text);
        }
    }
    markClosed(code, reason) {
        if (this.closed)
            return;
        this.closed = true;
        this.recvBuffer = Buffer.alloc(0);
        this.fragmentedChunks = null;
        this.fragmentedBytes = 0;
        for (const cb of this.closeListeners) {
            cb(code, reason);
        }
    }
}
export class WsServer {
    heartbeatIntervalMs;
    maxPayloadBytes;
    clients = new Set();
    heartbeatTimer = null;
    constructor(options) {
        this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 25000;
        this.maxPayloadBytes = options?.maxPayloadBytes ?? MAX_WS_PAYLOAD_BYTES;
        this.ensureHeartbeatTimer();
    }
    handleUpgrade(req, socket, head, meta, onConnect) {
        const upgrade = req.headers['upgrade'];
        const key = req.headers['sec-websocket-key'];
        const validUpgrade = typeof upgrade === 'string' && upgrade.toLowerCase() === 'websocket';
        const validKey = typeof key === 'string' && key.trim().length > 0;
        const validMethod = !req.method || req.method.toUpperCase() === 'GET';
        if (!validUpgrade || !validKey || !validMethod) {
            if (!socket.destroyed && socket.writable) {
                socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => {
                    if (!socket.destroyed)
                        socket.destroy();
                });
            }
            else {
                socket.destroy();
            }
            return false;
        }
        const accept = crypto
            .createHash('sha1')
            .update(key.trim() + WS_GUID)
            .digest('base64');
        const responseHeaders = 'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n` +
            '\r\n';
        socket.setNoDelay(true);
        socket.write(responseHeaders);
        const client = new WsClient(socket, meta, this.maxPayloadBytes);
        this.clients.add(client);
        client.onClose(() => {
            this.clients.delete(client);
        });
        this.ensureHeartbeatTimer();
        onConnect(client);
        client.start(head);
        return true;
    }
    getClients() {
        return Array.from(this.clients).filter((client) => !client.isClosed);
    }
    broadcastJson(data, predicate) {
        const text = JSON.stringify(data);
        for (const client of this.clients) {
            if (client.isClosed)
                continue;
            if (predicate && !predicate(client))
                continue;
            client.sendText(text);
        }
    }
    closeAll(code = 1001, reason = 'Server closing') {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        for (const client of Array.from(this.clients)) {
            client.close(code, reason);
        }
        this.clients.clear();
    }
    ensureHeartbeatTimer() {
        if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0)
            return;
        this.heartbeatTimer = setInterval(() => this.tickHeartbeat(), this.heartbeatIntervalMs);
        this.heartbeatTimer.unref();
    }
    tickHeartbeat() {
        for (const client of Array.from(this.clients)) {
            if (client.isClosed) {
                this.clients.delete(client);
                continue;
            }
            if (client.missedPongs >= 2) {
                client.close(1001, 'Heartbeat timeout');
                this.clients.delete(client);
            }
            else {
                client.missedPongs += 1;
                client.ping();
            }
        }
    }
}
