import { spawn } from 'child_process';
import * as os from 'os';
const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
/**
 * Discovers non-internal IPv4 LAN URLs for the given local HTTP port,
 * falling back to http://127.0.0.1:<port> when no LAN interface is present.
 */
export function getLanUrls(port, networkInterfacesFn = os.networkInterfaces) {
    const urls = [];
    const seen = new Set();
    const interfaces = networkInterfacesFn();
    for (const entries of Object.values(interfaces)) {
        if (!entries)
            continue;
        for (const iface of entries) {
            const family = iface.family;
            if (!iface.internal && (family === 'IPv4' || family === 4) && iface.address) {
                const url = `http://${iface.address}:${port}`;
                if (!seen.has(url)) {
                    seen.add(url);
                    urls.push(url);
                }
            }
        }
    }
    if (urls.length === 0) {
        urls.push(`http://127.0.0.1:${port}`);
    }
    return urls;
}
/**
 * Manages optional public access tunnels for Code Compass multiplayer rooms
 * (managed `cloudflared` quick-tunnel or user-provided custom URL).
 */
export class TunnelManager {
    spawnFn;
    networkInterfacesFn;
    startupTimeoutMs;
    child = null;
    startupTimer = null;
    pendingCancel = null;
    localPort;
    info = {
        mode: 'none',
        status: 'stopped'
    };
    constructor(options = {}) {
        this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts));
        this.networkInterfacesFn = options.networkInterfacesFn ?? os.networkInterfaces;
        this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    }
    getInfo(localPort) {
        const port = localPort ?? this.localPort;
        const base = { ...this.info };
        if (port !== undefined) {
            base.localUrl = `http://127.0.0.1:${port}`;
            base.lanUrl = getLanUrls(port, this.networkInterfacesFn)[0];
        }
        return base;
    }
    async startCloudflared(localPort) {
        this.stop();
        this.localPort = localPort;
        this.info = {
            mode: 'cloudflared',
            status: 'starting'
        };
        const targetUrl = `http://127.0.0.1:${localPort}`;
        return new Promise((resolve) => {
            let settled = false;
            const cleanupTimer = () => {
                if (this.startupTimer) {
                    clearTimeout(this.startupTimer);
                    this.startupTimer = null;
                }
            };
            const finish = (nextInfo) => {
                if (settled)
                    return;
                settled = true;
                cleanupTimer();
                this.pendingCancel = null;
                this.info = nextInfo;
                resolve(this.getInfo(localPort));
            };
            let proc;
            try {
                proc = this.spawnFn('cloudflared', ['tunnel', '--url', targetUrl], {
                    stdio: ['ignore', 'pipe', 'pipe']
                });
            }
            catch (err) {
                const message = err?.code === 'ENOENT'
                    ? 'cloudflared not found. Install cloudflared or enter a custom tunnel URL.'
                    : `Failed to start cloudflared: ${err?.message || String(err)}`;
                finish({ mode: 'cloudflared', status: 'error', error: message });
                return;
            }
            this.child = proc;
            this.pendingCancel = () => {
                finish({ mode: 'none', status: 'stopped' });
            };
            const handleChunk = (chunk) => {
                if (settled)
                    return;
                const text = chunk.toString();
                const match = text.match(TRYCLOUDFLARE_RE);
                if (match) {
                    finish({
                        mode: 'cloudflared',
                        status: 'active',
                        publicUrl: match[0]
                    });
                }
            };
            proc.stdout?.on('data', handleChunk);
            proc.stderr?.on('data', handleChunk);
            proc.on('error', (err) => {
                if (this.child === proc) {
                    this.child = null;
                }
                const message = err?.code === 'ENOENT'
                    ? 'cloudflared not found. Install cloudflared or enter a custom tunnel URL.'
                    : `cloudflared process error: ${err?.message || String(err)}`;
                if (!settled) {
                    finish({ mode: 'cloudflared', status: 'error', error: message });
                }
                else if (this.info.mode === 'cloudflared') {
                    this.info = { mode: 'cloudflared', status: 'error', error: message };
                }
            });
            proc.on('exit', (code) => {
                if (this.child === proc) {
                    this.child = null;
                }
                if (!settled) {
                    finish({
                        mode: 'cloudflared',
                        status: 'error',
                        error: `cloudflared exited before tunnel became ready (code ${code ?? 'null'}).`
                    });
                }
                else if (this.info.mode === 'cloudflared' && this.info.status === 'active') {
                    this.info = { mode: 'none', status: 'stopped' };
                }
            });
            this.startupTimer = setTimeout(() => {
                if (settled)
                    return;
                this.killChild(proc);
                if (this.child === proc) {
                    this.child = null;
                }
                finish({
                    mode: 'cloudflared',
                    status: 'error',
                    error: `Timed out waiting ${Math.round(this.startupTimeoutMs / 1000)}s for cloudflared tunnel URL.`
                });
            }, this.startupTimeoutMs);
            if (typeof this.startupTimer.unref === 'function') {
                this.startupTimer.unref();
            }
        });
    }
    setCustomUrl(rawUrl) {
        const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
        let parsed;
        try {
            parsed = new URL(trimmed);
        }
        catch {
            const msg = 'Invalid tunnel URL. Please enter a valid http:// or https:// URL.';
            this.info = { mode: 'custom', status: 'error', error: msg };
            throw new Error(msg);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            const msg = `Unsupported tunnel URL protocol "${parsed.protocol}". Use http:// or https://.`;
            this.info = { mode: 'custom', status: 'error', error: msg };
            throw new Error(msg);
        }
        this.stop();
        const normalized = parsed.toString().replace(/\/+$/, '');
        this.info = {
            mode: 'custom',
            status: 'active',
            publicUrl: normalized
        };
        return this.getInfo();
    }
    stop() {
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        const proc = this.child;
        this.child = null;
        if (proc) {
            this.killChild(proc);
        }
        if (this.pendingCancel) {
            const cancel = this.pendingCancel;
            this.pendingCancel = null;
            cancel();
        }
        this.info = {
            mode: 'none',
            status: 'stopped'
        };
        return this.getInfo();
    }
    killChild(proc) {
        try {
            if (!proc.killed) {
                proc.kill();
            }
        }
        catch {
            // Ignore errors when process already exited
        }
    }
}
