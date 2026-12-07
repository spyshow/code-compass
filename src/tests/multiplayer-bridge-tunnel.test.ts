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

  // Even without conversationId, prioritizes antigravity (auto-creates conversation on first prompt)
  assert.strictEqual(bridge.detectMode(), 'antigravity');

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
    assert.deepStrictEqual(apiCalls[0].slice(0, 3), ['send-message', '--as-user', convId]);
    assert.ok(apiCalls[0][3].includes('[Multiplayer • @Bob] Fix the bug'));
    assert.deepStrictEqual(statuses[0], { status: 'thinking', mode: 'antigravity' });

    // Append system/generic lines, an intermediate tool_calls turn, and then a final model reply
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'ignore me' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'tool output ignore' }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Checking...',
          tool_calls: [{ name: 'read_file' }]
        }),
        JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'New agent answer!' })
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

test('AgentBridge Tier 1 (antigravity): auto-creates conversation via new-conversation when conversationId is unset and reuses it on follow-up prompts', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-autocreate-'));
  const createdConvId = 'conv-created-1';
  const apiCalls: string[][] = [];
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge({
    isAgentAvailable: () => true,
    isGeminiConfigured: () => false,
    execAgentApi: async (args) => {
      apiCalls.push(args);
      if (args[0] === 'new-conversation') {
        return { response: { conversationId: createdConvId } };
      }
      return { ok: true };
    },
    transcriptBaseDir: tmpBrain,
    tailIntervalMs: 25,
    tailTimeoutMs: 2000
  });

  try {
    assert.strictEqual(bridge.detectMode(), 'antigravity');

    const mode1 = await bridge.dispatchPrompt({
      authorName: 'Jihad',
      prompt: 'hi',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.strictEqual(mode1, 'antigravity');
    assert.strictEqual(apiCalls.length, 1);
    assert.deepStrictEqual(apiCalls[0].slice(0, 3), [
      'new-conversation',
      '--title',
      'Multiplayer: Code Compass'
    ]);
    assert.ok(apiCalls[0][3].includes('[Multiplayer • @Jihad] hi'));
    assert.strictEqual(bridge.getConversationId(), createdConvId);

    const logsDir = path.join(tmpBrain, createdConvId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'First reply!' }) + '\n',
      'utf8'
    );

    await waitFor(() => outputs.length >= 1 && statuses[statuses.length - 1]?.status === 'idle');
    assert.strictEqual(outputs[0].text, 'First reply!');

    const mode2 = await bridge.dispatchPrompt({
      authorName: 'Alex',
      prompt: 'follow up',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.strictEqual(mode2, 'antigravity');
    assert.strictEqual(apiCalls.length, 2);
    assert.deepStrictEqual(apiCalls[1].slice(0, 3), ['send-message', '--as-user', createdConvId]);
    assert.ok(apiCalls[1][3].includes('[Multiplayer • @Alex] follow up'));

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Second reply!' }) + '\n',
      'utf8'
    );

    await waitFor(() => outputs.length >= 2 && statuses[statuses.length - 1]?.status === 'idle');
    assert.strictEqual(outputs[1].text, 'Second reply!');
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge Tier 1 (antigravity): immediately reports send-message errors and resets to idle', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-err-'));
  const convId = 'conv-err';
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      execAgentApi: async () => {
        throw new Error('conversation not found');
      },
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 25,
      tailTimeoutMs: 5000
    },
    convId
  );

  try {
    const started = Date.now();
    await bridge.dispatchPrompt({
      authorName: 'Bob',
      prompt: 'Hello?',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.ok(Date.now() - started < 1000, 'should fail immediately without waiting for tailTimeoutMs');
    assert.strictEqual(outputs.length, 1);
    assert.strictEqual(outputs[0].isSystem, true);
    assert.ok(outputs[0].text.includes('conversation not found'));
    assert.deepStrictEqual(statuses[statuses.length - 1], { status: 'idle', mode: 'antigravity' });
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge Tier 1 (antigravity): treats JSON error payloads from exit-0 agentapi as immediate failures', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-json-err-'));
  const convId = 'conv-json-err';
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      execAgentApi: async () => ({ response: {}, error: 'permission denied' }),
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 25,
      tailTimeoutMs: 5000
    },
    convId
  );

  try {
    const started = Date.now();
    await bridge.dispatchPrompt({
      authorName: 'Bob',
      prompt: 'Hello?',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.ok(Date.now() - started < 1000, 'should fail immediately without waiting for tailTimeoutMs');
    assert.strictEqual(outputs.length, 1);
    assert.strictEqual(outputs[0].isSystem, true);
    assert.ok(outputs[0].text.includes('permission denied'));
    assert.deepStrictEqual(statuses[statuses.length - 1], { status: 'idle', mode: 'antigravity' });
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge Tier 1 (antigravity): falls back to positional send-message if --as-user is rejected', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-fallback-'));
  const convId = 'conv-fallback';
  const logsDir = path.join(tmpBrain, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, '', 'utf8');

  const apiCalls: string[][] = [];
  const statuses: Array<{ status: string; mode: string }> = [];
  const outputs: Array<{ text: string; isSystem?: boolean }> = [];

  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      execAgentApi: async (args) => {
        apiCalls.push(args);
        if (args.includes('--as-user')) {
          throw new Error('unknown flag: --as-user (only available to sidecars)');
        }
        return { ok: true };
      },
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 25,
      tailTimeoutMs: 2000
    },
    convId
  );

  try {
    await bridge.dispatchPrompt({
      authorName: 'Alice',
      prompt: 'Check tests',
      recentMessages: [],
      workspaceName: 'Code Compass',
      onStatus: (status, mode) => statuses.push({ status, mode }),
      onOutput: (text, isSystem) => outputs.push({ text, isSystem })
    });

    assert.strictEqual(apiCalls.length, 2);
    assert.deepStrictEqual(apiCalls[0].slice(0, 3), ['send-message', '--as-user', convId]);
    assert.deepStrictEqual(apiCalls[1].slice(0, 2), ['send-message', convId]);

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Fallback worked!' }) + '\n',
      'utf8'
    );

    await waitFor(() => outputs.length > 0 && statuses.some((s) => s.status === 'idle'));
    assert.strictEqual(outputs[0].text, 'Fallback worked!');
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge.startActivityMonitor detects in-flight Host IDE activity on attach and tracks thinking <-> idle transitions', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-monitor-'));
  const convId = 'conv-monitor-1';
  const logsDir = path.join(tmpBrain, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');

  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Fix bug' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command' }]
      })
    ].join('\n') + '\n',
    'utf8'
  );

  const statuses: Array<{ status: string; mode: string }> = [];
  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 20,
      activityStaleMs: 2000
    },
    convId
  );

  try {
    bridge.startActivityMonitor((status, mode) => statuses.push({ status, mode }));
    assert.deepStrictEqual(statuses[0], { status: 'thinking', mode: 'antigravity' });

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done!' }) + '\n',
      'utf8'
    );
    await waitFor(() => statuses.some((s) => s.status === 'idle'));
    assert.deepStrictEqual(statuses[statuses.length - 1], { status: 'idle', mode: 'antigravity' });

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Next task' }) + '\n',
      'utf8'
    );
    await waitFor(() => statuses.length >= 3 && statuses[statuses.length - 1].status === 'thinking');
    assert.deepStrictEqual(statuses[statuses.length - 1], { status: 'thinking', mode: 'antigravity' });
  } finally {
    bridge.dispose();
    fs.rmSync(tmpBrain, { recursive: true, force: true });
  }
});

test('AgentBridge.startActivityMonitor reverts stale thinking state to idle if cancelled', async () => {
  const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-brain-stale-'));
  const convId = 'conv-stale-1';
  const logsDir = path.join(tmpBrain, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');

  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Cancelled task' }) + '\n',
    'utf8'
  );

  const statuses: Array<{ status: string; mode: string }> = [];
  const bridge = new AgentBridge(
    {
      isAgentAvailable: () => true,
      isGeminiConfigured: () => false,
      transcriptBaseDir: tmpBrain,
      tailIntervalMs: 20,
      activityStaleMs: 80
    },
    convId
  );

  try {
    bridge.startActivityMonitor((status, mode) => statuses.push({ status, mode }));
    assert.deepStrictEqual(statuses[0], { status: 'thinking', mode: 'antigravity' });

    await waitFor(() => statuses.some((s) => s.status === 'idle'), 1500);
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
