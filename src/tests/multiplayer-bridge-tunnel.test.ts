import { test } from 'node:test';
import * as assert from 'node:assert';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  AINotConfiguredError,
  generateJson,
  generateText
} from '../modules/ai/gemini-client.js';
import { AgentBridge } from '../modules/multiplayer/agent-bridge.js';
import type { RoomMessage } from '../modules/multiplayer/types.js';
import { getLanUrls, TunnelManager } from '../modules/multiplayer/tunnel-manager.js';

function createMockChildProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    kill: () => boolean;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  return proc;
}

function waitFor(condition: () => boolean, timeoutMs = 2000, intervalMs = 15): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, intervalMs);
  });
}

test('gemini-client: generateText and generateJson share raw call and throw AINotConfiguredError when unconfigured', async () => {
  const origKey = process.env.GEMINI_API_KEY;
  const origGoogleKey = process.env.GOOGLE_API_KEY;
  const origSettings = process.env.AGY_AI_SETTINGS_PATH;
  const origFetch = globalThis.fetch;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gemini-test-'));

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    process.env.AGY_AI_SETTINGS_PATH = path.join(tmpDir, 'nonexistent.json');

    await assert.rejects(
      () => generateText('sys', 'hello'),
      (err: unknown) => err instanceof AINotConfiguredError
    );

    process.env.GEMINI_API_KEY = 'test-key-123';
    const capturedBodies: any[] = [];

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      capturedBodies.push(body);
      const mime = body?.generationConfig?.responseMimeType;
      const text = mime === 'application/json' ? '```json\n{"ok":true}\n```' : 'Plain text reply';
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text }] } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const plain = await generateText('System prompt', 'User prompt', 5000);
    assert.strictEqual(plain, 'Plain text reply');
    assert.strictEqual(capturedBodies[0].generationConfig.responseMimeType, 'text/plain');

    const json = await generateJson<{ ok: boolean }>('System prompt', 'User prompt', 5000);
    assert.deepStrictEqual(json, { ok: true });
    assert.strictEqual(capturedBodies[1].generationConfig.responseMimeType, 'application/json');

    // Error status handling in shared callGeminiRaw
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'Bad key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      })) as typeof fetch;

    await assert.rejects(
      () => generateText('sys', 'hi', 5000),
      /Gemini API error \(401\): Bad key/
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origKey;
    if (origGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = origGoogleKey;
    if (origSettings === undefined) delete process.env.AGY_AI_SETTINGS_PATH;
    else process.env.AGY_AI_SETTINGS_PATH = origSettings;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgentBridge: detectMode prioritizes antigravity > gemini > mcp and formatPromptForAgent includes attachments', () => {
  const bridge = new AgentBridge({
    isAgentAvailable: () => true,
    isGeminiConfigured: () => true
  });

  // Without conversationId, falls back to gemini
  assert.strictEqual(bridge.detectMode(), 'gemini');

  bridge.setConversationId('conv-123');
  assert.strictEqual(bridge.getConversationId(), 'conv-123');
  assert.strictEqual(bridge.detectMode(), 'antigravity');

  const geminiOnly = new AgentBridge(
    {
      isAgentAvailable: () => false,
      isGeminiConfigured: () => true
    },
    'conv-123'
  );
  assert.strictEqual(geminiOnly.detectMode(), 'gemini');

  const mcpOnly = new AgentBridge(
    {
      isAgentAvailable: () => false,
      isGeminiConfigured: () => false
    },
    'conv-123'
  );
  assert.strictEqual(mcpOnly.detectMode(), 'mcp');

  const formatted = bridge.formatPromptForAgent('Alice', 'Check auth flow', [
    { source: 'roadmap', id: 'f1', title: 'Auth Refactor', summary: 'Split JWT middleware' }
  ]);
  assert.ok(formatted.includes('[Multiplayer • @Alice] Check auth flow'));
  assert.ok(formatted.includes('[Attached roadmap: Auth Refactor] Split JWT middleware'));
});

test('AgentBridge Tier 1 (antigravity): tails transcript.jsonl by byte offset without replaying old lines', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-'));
  const convId = 'conv-tail-1';
  const logsDir = path.join(tmpBrain, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');

  // Old messages written prior to dispatch must NOT be replayed
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: 'Old assistant message that should never appear'
    }) + '\n',
    'utf8'
  );

  const apiCalls: string[][] = [];
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      execAgentApi: async (args) => {
        apiCalls.push(args);
        return { ok: true };
      },
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 25,
      tailTimeoutMs: 2000
    },
    convId
  );

  try {
    const mode = await bridge.dispatchPrompt({
      authorName: 'Bob',
      prompt: 'Fix the bug',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, m) => statuses.push({ status, mode: m }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.strictEqual(mode, 'antigravity');
    assert.strictEqual(apiCalls.length, 1);
    assert.deepStrictEqual(apiCalls[0].slice(0, 3), ['send-message', '--conversation-id', convId]);
    assert.ok(apiCalls[0][3].includes('[Multiplayer • @Bob] Fix the bug'));
    assert.deepStrictEqual(statuses[0], { status: 'thinking', mode: 'antigravity' });

    // Append system/generic lines and then a model reply
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'ignore me' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'tool output ignore' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'New agent answer!' })
      ].join('\n') + '\n',
      'utf8'
    );

    await waitFor(() => outputs.length > 0 && statuses.some((s) => s.status === 'idle'));

    assert.strictEqual(outputs.length, 1);
    assert.strictEqual(outputs[0].text, 'New agent answer!');
    assert.deepStrictEqual(statuses[statuses.length - 1], { status: 'idle', mode: 'antigravity' });
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge Tier 1 (antigravity): times out cleanly and sets idle', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-timeout-'));
  const convId = 'conv-timeout';
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      execAgentApi: async () => ({ ok: true }),
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 20,
      tailTimeoutMs: 70
    },
    convId
  );

  try {
    await bridge.dispatchPrompt({
      authorName: 'Bob',
      prompt: 'Hello?',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    await waitFor(() => statuses.some((s) => s.status === 'idle'), 1500);
    assert.strictEqual(statuses[statuses.length - 1].status, 'idle');
    assert.ok(outputs.some((o) => o.isSystem === true));
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge Tier 2 (gemini): calls generateText with recent context and handles errors cleanly', async () => {
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];
  let capturedPrompt = '';

  const recentMessages: RoomMessage[] = [
    {
      id: 'm1',
      kind: 'chat',
      authorId: 'u1',
      authorName: 'Alice',
      authorRole: 'editor',
      content: 'Looking at routes',
      createdAt: new Date().toISOString()
    }
  ];

  const bridge = new AgentBridge({
    isAgentAvailable: () => false,
    isGeminiConfigured: () => true,
    generateText: async (_sys, prompt) => {
      capturedPrompt = prompt;
      return 'Gemini says hello';
    }
  });

  const mode = await bridge.dispatchPrompt({
    authorName: 'Bob',
    prompt: 'Explain server.ts',
    recentMessages,
    workspaceName: 'Code Compass',
    onStatus: (status, m) => statuses.push({ status, mode: m }),
    onOutput: (text, isSystem) => outputs.push({ text, isSystem })
  });

  assert.strictEqual(mode, 'gemini');
  assert.ok(capturedPrompt.includes('Alice: Looking at routes'));
  assert.ok(capturedPrompt.includes('[Multiplayer • @Bob] Explain server.ts'));
  assert.deepStrictEqual(statuses, [
    { status: 'thinking', mode: 'gemini' },
    { status: 'idle', mode: 'gemini' }
  ]);
  assert.deepStrictEqual(outputs, [{ text: 'Gemini says hello', isSystem: undefined }]);

  // Error path
  const errStatuses: Array<{ status: string; mode: string }> = [];
  const errOutputs: Array<{ text: string; isSystem?: boolean }> = [];
  const failingBridge = new AgentBridge({
    isAgentAvailable: () => false,
    isGeminiConfigured: () => true,
    generateText: async () => {
      throw new Error('Quota exceeded');
    }
  });

  await failingBridge.dispatchPrompt({
    authorName: 'Bob',
    prompt: 'Trigger fail',
    recentMessages: [],
    workspaceName: 'Code Compass',
    onStatus: (status, m) => errStatuses.push({ status, mode: m }),
    onOutput: (text, isSystem) => errOutputs.push({ text, isSystem })
  });

  assert.deepStrictEqual(errStatuses, [
    { status: 'thinking', mode: 'gemini' },
    { status: 'idle', mode: 'gemini' }
  ]);
  assert.strictEqual(errOutputs.length, 1);
  assert.strictEqual(errOutputs[0].isSystem, true);
  assert.ok(errOutputs[0].text.includes('Quota exceeded'));
});

test('AgentBridge Tier 3 (mcp): queues prompt with system notice and sets idle', async () => {
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge({
    isAgentAvailable: () => false,
    isGeminiConfigured: () => false
  });

  const mode = await bridge.dispatchPrompt({
    authorName: 'Cara',
    prompt: 'Run audit',
    recentMessages: [],
    workspaceName: 'Code Compass',
    onStatus: (status, m) => statuses.push({ status, mode: m }),
    onOutput: (text, isSystem) => outputs.push({ text, isSystem })
  });

  assert.strictEqual(mode, 'mcp');
  assert.deepStrictEqual(statuses, [{ status: 'idle', mode: 'mcp' }]);
  assert.strictEqual(outputs.length, 1);
  assert.strictEqual(outputs[0].isSystem, true);
  assert.ok(outputs[0].text.includes('multiplayer_get_messages'));
  assert.ok(outputs[0].text.includes('multiplayer_post_update'));
});

test('getLanUrls returns non-internal IPv4 URLs and falls back to 127.0.0.1', () => {
  const urls = getLanUrls(4321, () => ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [
      { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '192.168.1.42/24' },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: 'fe80::1/64', scopeid: 1 }
    ]
  }));
  assert.deepStrictEqual(urls, ['http://192.168.1.42:4321']);

  const fallback = getLanUrls(4321, () => ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }]
  }));
  assert.deepStrictEqual(fallback, ['http://127.0.0.1:4321']);
});

test('TunnelManager: parses trycloudflare URL from stderr, handles ENOENT, timeout, custom URL, and stop', async () => {
  let activeProc = createMockChildProcess();
  let capturedCmd = '';
  let capturedArgs: string[] = [];

  const manager = new TunnelManager({
    spawnFn: ((cmd: string, args: string[]) => {
      capturedCmd = cmd;
      capturedArgs = args;
      return activeProc as any;
    }) as any,
    networkInterfacesFn: () => ({}),
    startupTimeoutMs: 200
  });

  // Start cloudflared & emit URL on stderr
  const startPromise = manager.startCloudflared(4444);
  activeProc.stderr.write('2026-12-07 INF |  https://cool-tunnel-abc.trycloudflare.com  |\n');
  const info = await startPromise;

  assert.strictEqual(capturedCmd, 'cloudflared');
  assert.deepStrictEqual(capturedArgs, ['tunnel', '--url', 'http://127.0.0.1:4444']);
  assert.strictEqual(info.mode, 'cloudflared');
  assert.strictEqual(info.status, 'active');
  assert.strictEqual(info.publicUrl, 'https://cool-tunnel-abc.trycloudflare.com');
  assert.strictEqual(info.localUrl, 'http://127.0.0.1:4444');

  // stop() kills active child and resets state
  const stopped = manager.stop();
  assert.strictEqual(activeProc.killed, true);
  assert.strictEqual(stopped.mode, 'none');
  assert.strictEqual(stopped.status, 'stopped');

  // ENOENT handling
  activeProc = createMockChildProcess();
  const enoentPromise = manager.startCloudflared(4444);
  const enoentErr = Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' });
  activeProc.emit('error', enoentErr);
  const enoentInfo = await enoentPromise;
  assert.strictEqual(enoentInfo.status, 'error');
  assert.ok(enoentInfo.error?.includes('cloudflared not found'));

  // Timeout handling
  activeProc = createMockChildProcess();
  const timeoutInfo = await manager.startCloudflared(4444);
  assert.strictEqual(timeoutInfo.status, 'error');
  assert.strictEqual(activeProc.killed, true);

  // Custom URL validation
  const custom = manager.setCustomUrl('https://my-tunnel.example.com/');
  assert.strictEqual(custom.mode, 'custom');
  assert.strictEqual(custom.status, 'active');
  assert.strictEqual(custom.publicUrl, 'https://my-tunnel.example.com');

  assert.throws(() => manager.setCustomUrl('ftp://invalid-protocol.example.com'));
  assert.throws(() => manager.setCustomUrl('not a url'));
});
