import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execAgentApi, isAntigravityAgentAvailable } from '../ai/antigravity-agent.js';
import { generateText } from '../ai/gemini-client.js';
import { isAIConfigured } from '../ai/settings.js';
const DEFAULT_TAIL_INTERVAL_MS = 1500;
const DEFAULT_TAIL_TIMEOUT_MS = 120000;
const IGNORED_ENTRY_TYPES = new Set(['GENERIC', 'SYSTEM_MESSAGE', 'USER_MESSAGE']);
function extractTextFromParts(parts) {
    if (!Array.isArray(parts))
        return '';
    return parts
        .filter((p) => p && !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();
}
function extractTranscriptAssistantText(entry) {
    if (!entry || typeof entry !== 'object')
        return null;
    const source = typeof entry.source === 'string' ? entry.source.toUpperCase() : '';
    const type = typeof entry.type === 'string' ? entry.type.toUpperCase() : '';
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase() : '';
    if (source === 'SYSTEM' || source === 'USER' || role === 'system' || role === 'user') {
        return null;
    }
    if (type && IGNORED_ENTRY_TYPES.has(type)) {
        return null;
    }
    const isModelEntry = source === 'MODEL' ||
        role === 'assistant' ||
        role === 'model' ||
        type === 'PLANNER_RESPONSE' ||
        type === 'ASSISTANT_RESPONSE' ||
        type === 'MODEL_RESPONSE' ||
        type === 'RESPONSE' ||
        type === 'ASSISTANT' ||
        type === 'MODEL';
    if (!isModelEntry) {
        return null;
    }
    let text = '';
    if (typeof entry.content === 'string') {
        text = entry.content.trim();
    }
    else if (typeof entry.text === 'string') {
        text = entry.text.trim();
    }
    else if (typeof entry.message === 'string') {
        text = entry.message.trim();
    }
    else if (Array.isArray(entry.parts)) {
        text = extractTextFromParts(entry.parts);
    }
    else if (Array.isArray(entry.content)) {
        text = extractTextFromParts(entry.content);
    }
    return text.length > 0 ? text : null;
}
function readAppendedBytes(filePath, offset) {
    const stat = fs.statSync(filePath);
    if (stat.size <= offset) {
        return { chunk: '', nextOffset: stat.size < offset ? stat.size : offset };
    }
    const length = stat.size - offset;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(filePath, 'r');
    try {
        const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
        return {
            chunk: buffer.subarray(0, bytesRead).toString('utf8'),
            nextOffset: offset + bytesRead
        };
    }
    finally {
        fs.closeSync(fd);
    }
}
/**
 * 3-Tier AI Agent Bridge for Code Compass Multiplayer Rooms:
 * 1. Antigravity live conversation via `agentapi send-message` + `transcript.jsonl` tailing
 * 2. Gemini REST API fallback via `generateText`
 * 3. MCP-queued fallback for external connected agents
 */
export class AgentBridge {
    deps;
    conversationId;
    activeTailTimer = null;
    tailGeneration = 0;
    constructor(deps = {}, initialConversationId) {
        this.deps = {
            execAgentApi: deps.execAgentApi ?? ((args) => execAgentApi(args)),
            isAgentAvailable: deps.isAgentAvailable ?? isAntigravityAgentAvailable,
            generateText: deps.generateText ?? ((sys, prompt) => generateText(sys, prompt)),
            isGeminiConfigured: deps.isGeminiConfigured ?? isAIConfigured,
            transcriptBaseDir: deps.transcriptBaseDir ?? path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
            tailIntervalMs: deps.tailIntervalMs ?? DEFAULT_TAIL_INTERVAL_MS,
            tailTimeoutMs: deps.tailTimeoutMs ?? DEFAULT_TAIL_TIMEOUT_MS
        };
        this.setConversationId(initialConversationId);
    }
    setConversationId(conversationId) {
        const trimmed = conversationId?.trim();
        this.conversationId = trimmed ? trimmed : undefined;
    }
    getConversationId() {
        return this.conversationId;
    }
    detectMode() {
        if (this.conversationId && this.deps.isAgentAvailable()) {
            return 'antigravity';
        }
        if (this.deps.isGeminiConfigured()) {
            return 'gemini';
        }
        return 'mcp';
    }
    formatPromptForAgent(authorName, prompt, attachments) {
        const header = `[Multiplayer • @${authorName}] ${prompt}`;
        if (!attachments || attachments.length === 0) {
            return header;
        }
        const attachmentLines = attachments.map((a) => `[Attached ${a.source}: ${a.title}] ${a.summary}`);
        return `${header}\n${attachmentLines.join('\n')}`;
    }
    async dispatchPrompt(input) {
        const mode = this.detectMode();
        const formatted = this.formatPromptForAgent(input.authorName, input.prompt, input.attachments);
        if (mode === 'antigravity') {
            await this.dispatchAntigravity(formatted, input);
            return 'antigravity';
        }
        if (mode === 'gemini') {
            await this.dispatchGemini(formatted, input);
            return 'gemini';
        }
        input.onOutput(`Prompt from @${input.authorName} has been queued for any connected MCP agent (use multiplayer_get_messages to read and multiplayer_post_update to reply).`, true);
        input.onStatus('idle', 'mcp');
        return 'mcp';
    }
    async dispatchAntigravity(formattedPrompt, input) {
        const convId = this.conversationId;
        if (!convId) {
            input.onStatus('idle', 'mcp');
            return;
        }
        this.stopTailing();
        const generation = ++this.tailGeneration;
        input.onStatus('thinking', 'antigravity');
        const transcriptPath = path.join(this.deps.transcriptBaseDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        let offset = 0;
        try {
            if (fs.existsSync(transcriptPath)) {
                offset = fs.statSync(transcriptPath).size;
            }
        }
        catch {
            offset = 0;
        }
        try {
            await this.deps.execAgentApi(['send-message', '--conversation-id', convId, formattedPrompt]);
        }
        catch (err) {
            input.onOutput(`Failed to send prompt to Antigravity agent: ${err?.message || String(err)}`, true);
            input.onStatus('idle', 'antigravity');
            return;
        }
        // If disposed or superseded while execAgentApi was running, do not start a stale tailer.
        if (generation !== this.tailGeneration) {
            return;
        }
        this.startTailing(transcriptPath, offset, generation, input);
    }
    startTailing(transcriptPath, initialOffset, generation, input) {
        let offset = initialOffset;
        let remainder = '';
        const startedAt = Date.now();
        const finish = (emitTimeoutNotice) => {
            this.stopTailing();
            if (emitTimeoutNotice) {
                input.onOutput('Timed out waiting for Antigravity agent response in conversation transcript.', true);
            }
            input.onStatus('idle', 'antigravity');
        };
        const poll = () => {
            if (generation !== this.tailGeneration) {
                this.stopTailing();
                return;
            }
            try {
                if (fs.existsSync(transcriptPath)) {
                    const { chunk, nextOffset } = readAppendedBytes(transcriptPath, offset);
                    offset = nextOffset;
                    if (chunk) {
                        const combined = remainder + chunk;
                        const lines = combined.split(/\r?\n/);
                        remainder = '';
                        let emittedReply = false;
                        for (let i = 0; i < lines.length; i++) {
                            const line = lines[i].trim();
                            if (!line)
                                continue;
                            try {
                                const entry = JSON.parse(line);
                                const text = extractTranscriptAssistantText(entry);
                                if (text) {
                                    input.onOutput(text);
                                    emittedReply = true;
                                }
                            }
                            catch {
                                // Keep trailing incomplete JSON line for the next poll tick
                                if (i === lines.length - 1) {
                                    remainder = lines[i];
                                }
                            }
                        }
                        if (emittedReply) {
                            finish(false);
                            return;
                        }
                    }
                }
            }
            catch {
                // Ignore transient file read errors during concurrent writes
            }
            if (Date.now() - startedAt >= this.deps.tailTimeoutMs) {
                finish(true);
            }
        };
        this.activeTailTimer = setInterval(poll, this.deps.tailIntervalMs);
        if (typeof this.activeTailTimer.unref === 'function') {
            this.activeTailTimer.unref();
        }
    }
    async dispatchGemini(formattedPrompt, input) {
        input.onStatus('thinking', 'gemini');
        const recentLines = input.recentMessages
            .slice(-12)
            .map((m) => `[${m.kind}] ${m.authorName}: ${m.content}`)
            .join('\n');
        const systemInstruction = [
            `You are the AI coding collaborator for the "${input.workspaceName}" workspace in a Code Compass multiplayer room.`,
            'Provide clear, concise, technically accurate responses grounded in the room context.'
        ].join(' ');
        const userPrompt = recentLines
            ? `Recent room messages:\n${recentLines}\n\nNew prompt:\n${formattedPrompt}`
            : formattedPrompt;
        try {
            const reply = await this.deps.generateText(systemInstruction, userPrompt);
            input.onOutput(reply.trim() || '(Empty response from Gemini)');
        }
        catch (err) {
            input.onOutput(`Gemini agent error: ${err?.message || String(err)}`, true);
        }
        finally {
            input.onStatus('idle', 'gemini');
        }
    }
    stopTailing() {
        if (this.activeTailTimer) {
            clearInterval(this.activeTailTimer);
            this.activeTailTimer = null;
        }
    }
    dispose() {
        this.tailGeneration++;
        this.stopTailing();
    }
}
