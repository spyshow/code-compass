import * as fs from 'fs';
import * as path from 'path';
import { AgencyDetector } from '../agency/detector.js';
const BUILT_IN_ACTIONS = [
    {
        command: 'review',
        label: 'Code Review',
        kind: 'action',
        argHint: '[file or focus]',
        description: 'Review current changes or target code for correctness, edge cases, security, and maintainability.',
        template: 'Review the current changes or specified files for correctness, edge cases, security, and maintainability.'
    },
    {
        command: 'plan',
        label: 'Implementation Plan',
        kind: 'action',
        argHint: '<goal>',
        description: 'Create a clear, step-by-step implementation plan before editing code.',
        template: 'Create a clear, step-by-step implementation plan before making any code edits.'
    },
    {
        command: 'debug',
        label: 'Systematic Debug',
        kind: 'action',
        argHint: '<issue>',
        description: 'Investigate and root-cause a bug, error, or failing test systematically.',
        template: 'Investigate the issue systematically, identify the root cause with evidence, and propose or apply a verified fix.'
    },
    {
        command: 'roadmap',
        label: 'AI Roadmap',
        kind: 'action',
        argHint: '[focus]',
        description: 'Analyze the repository and inspect or propose MoSCoW roadmap priorities.',
        template: 'Analyze the repository and inspect or propose MoSCoW roadmap priorities.'
    },
    {
        command: 'ideation',
        label: 'Codebase Ideation Audit',
        kind: 'action',
        argHint: '[scope]',
        description: 'Run a 4-pillar codebase audit (improvements, performance, security, code quality).',
        template: 'Run a 4-pillar codebase ideation audit covering improvements, performance, security, and code quality.'
    },
    {
        command: 'diff',
        label: 'Summarize Git Diff',
        kind: 'action',
        argHint: '[question]',
        description: 'Summarize and review the current uncommitted Git diff in the workspace.',
        template: 'Inspect and summarize the current uncommitted Git changes in the workspace and highlight any risks.'
    }
];
function readHeadUtf8(filePath, maxBytes = 4096) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead).toString('utf8');
    }
    finally {
        fs.closeSync(fd);
    }
}
function sanitizeSlug(raw) {
    return raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}
function formatDisplayLabel(slug) {
    return slug
        .replace(/^agency-/, '')
        .split(/[-_]+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}
function parseFrontmatterHead(rawHead) {
    const normalized = rawHead.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let name;
    let description;
    let bodyStartIdx = 0;
    if (lines[0]?.trim() === '---') {
        for (let i = 1; i < lines.length; i += 1) {
            const line = lines[i];
            const trimmed = line.trim();
            if (trimmed === '---') {
                bodyStartIdx = i + 1;
                break;
            }
            const nameMatch = line.match(/^name:\s*['"]?(.+?)['"]?\s*$/i);
            if (nameMatch && !name) {
                name = nameMatch[1].trim();
                continue;
            }
            const descMatch = line.match(/^description:\s*(.*)$/i);
            if (descMatch && !description) {
                const val = descMatch[1].trim();
                if (val === '>' || val === '|' || val === '>-' || val === '|-') {
                    const blockLines = [];
                    for (let j = i + 1; j < lines.length; j += 1) {
                        const nextLine = lines[j];
                        if (nextLine.trim() === '---' || (/^[a-zA-Z0-9_-]+:\s*/.test(nextLine) && !/^\s/.test(nextLine))) {
                            i = j - 1;
                            break;
                        }
                        if (nextLine.trim()) {
                            blockLines.push(nextLine.trim());
                        }
                        if (j === lines.length - 1) {
                            i = j;
                        }
                    }
                    description = blockLines.join(' ').trim();
                }
                else {
                    description = val.replace(/^['"]|['"]$/g, '').trim();
                }
            }
        }
    }
    let bodyPreview;
    for (let i = bodyStartIdx; i < lines.length; i += 1) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed === '---')
            continue;
        bodyPreview = trimmed.replace(/^#+\s*/, '').trim();
        if (bodyPreview)
            break;
    }
    return { name, description, bodyPreview };
}
function truncateText(value, maxLen = 220) {
    const clean = value.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen)
        return clean;
    return clean.slice(0, maxLen - 1).trimEnd() + '…';
}
function uniqueExistingDirs(dirs) {
    const seen = new Set();
    const result = [];
    for (const dir of dirs) {
        try {
            const resolved = path.resolve(dir);
            const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            if (!seen.has(key) && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
                seen.add(key);
                result.push(resolved);
            }
        }
        catch {
            // Skip inaccessible directories
        }
    }
    return result;
}
/**
 * Discovers safe, read-only `/` slash commands (built-in actions, workspace workflows,
 * Prompt Library templates, installed skills, and Agency Agents) without exposing host paths.
 */
export function discoverSlashCommands(options) {
    const items = [];
    const seenCommands = new Set();
    const maxSkills = options.maxSkills ?? 400;
    const addItem = (item) => {
        const key = item.command.toLowerCase();
        if (!key || seenCommands.has(key))
            return false;
        seenCommands.add(key);
        items.push(item);
        return true;
    };
    // 1. Built-in actions
    for (const action of BUILT_IN_ACTIONS) {
        addItem({ ...action });
    }
    // 2. Workspace workflows
    const workflowDirs = uniqueExistingDirs(options.workflowDirs ?? [
        path.join(options.workspacePath, '.agent', 'workflows'),
        path.join(options.workspacePath, '.agents', 'workflows'),
        path.join(options.workspacePath, '.gemini', 'workflows')
    ]);
    const discoveredWorkflows = [];
    for (const dir of workflowDirs) {
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) {
                    continue;
                }
                const baseName = entry.name.slice(0, -3);
                const slug = sanitizeSlug(baseName);
                if (!slug)
                    continue;
                try {
                    const head = readHeadUtf8(path.join(dir, entry.name), 4096);
                    const parsed = parseFrontmatterHead(head);
                    const description = truncateText(parsed.description || parsed.bodyPreview || `Workspace workflow (${slug})`);
                    discoveredWorkflows.push({
                        command: slug,
                        label: formatDisplayLabel(slug) || slug,
                        kind: 'workflow',
                        description,
                        argHint: '[args]'
                    });
                }
                catch {
                    // Ignore unreadable workflow file
                }
            }
        }
        catch {
            // Ignore unreadable workflow dir
        }
    }
    discoveredWorkflows.sort((a, b) => a.command.localeCompare(b.command));
    for (const wf of discoveredWorkflows) {
        addItem(wf);
    }
    // 3. Prompt Library templates
    for (const prompt of options.prompts || []) {
        const rawSlug = sanitizeSlug(prompt.title || prompt.id);
        if (!rawSlug)
            continue;
        let command = rawSlug;
        if (seenCommands.has(command.toLowerCase())) {
            command = `prompt-${rawSlug}`;
        }
        const rawTemplate = typeof prompt.template === 'string' ? prompt.template.trim() : '';
        const template = rawTemplate.length > 4000 ? rawTemplate.slice(0, 4000) : rawTemplate;
        addItem({
            command,
            label: prompt.title || command,
            kind: 'prompt',
            description: truncateText(prompt.description || template || prompt.category || 'Prompt template'),
            template
        });
    }
    // 4. Installed Skills & Agency Agents
    const defaultSkillDirs = [
        ...new AgencyDetector().getCandidateSkillDirs(options.workspacePath),
        path.join(options.workspacePath, '.agent', 'skills'),
        path.join(options.workspacePath, '.gemini', 'skills')
    ];
    const skillDirs = uniqueExistingDirs(options.skillDirs ?? defaultSkillDirs);
    const skillItems = [];
    const agencyItems = [];
    const seenSkillSlugs = new Set();
    for (const dir of skillDirs) {
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name.startsWith('.'))
                    continue;
                const skillFile = path.join(dir, entry.name, 'SKILL.md');
                if (!fs.existsSync(skillFile))
                    continue;
                try {
                    const head = readHeadUtf8(skillFile, 4096);
                    const parsed = parseFrontmatterHead(head);
                    const rawSlug = parsed.name || entry.name;
                    const slug = sanitizeSlug(rawSlug);
                    if (!slug || seenSkillSlugs.has(slug))
                        continue;
                    seenSkillSlugs.add(slug);
                    const isAgency = slug.startsWith('agency-') || entry.name.startsWith('agency-');
                    const item = {
                        command: slug,
                        label: formatDisplayLabel(slug) || slug,
                        kind: isAgency ? 'agency' : 'skill',
                        description: truncateText(parsed.description ||
                            parsed.bodyPreview ||
                            (isAgency ? `Agency Agent (${slug})` : `Skill (${slug})`)),
                        argHint: '[task]'
                    };
                    if (isAgency) {
                        agencyItems.push(item);
                    }
                    else {
                        skillItems.push(item);
                    }
                }
                catch {
                    // Ignore unreadable SKILL.md
                }
            }
        }
        catch {
            // Ignore unreadable skill dir
        }
    }
    skillItems.sort((a, b) => a.command.localeCompare(b.command));
    agencyItems.sort((a, b) => a.command.localeCompare(b.command));
    let addedSkills = 0;
    for (const item of [...skillItems, ...agencyItems]) {
        if (addedSkills >= maxSkills)
            break;
        if (addItem(item)) {
            addedSkills += 1;
        }
    }
    return items;
}
/**
 * Expands a leading `/command [args]` prompt into clear instructions for the Host's AI Agent.
 */
export function expandSlashCommandPrompt(rawPrompt, commands) {
    const trimmed = rawPrompt.trim();
    const match = trimmed.match(/^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,80})(?:\s+([\s\S]*))?$/);
    if (!match) {
        return { expanded: rawPrompt };
    }
    const cmdName = match[1].toLowerCase();
    const rest = (match[2] || '').trim();
    const matched = commands.find((c) => c.command.toLowerCase() === cmdName);
    if (!matched) {
        return { expanded: rawPrompt };
    }
    switch (matched.kind) {
        case 'skill':
        case 'agency':
            return {
                matched,
                expanded: `[Skill: ${matched.command}] Load and follow the "${matched.command}" skill instructions (SKILL.md) to complete this request${rest ? `: ${rest}` : '.'}`
            };
        case 'workflow':
            return {
                matched,
                expanded: `[Workflow: /${matched.command}] Follow the workspace workflow "${matched.command}"${rest ? ` for this request: ${rest}` : '.'}`
            };
        case 'action':
            return {
                matched,
                expanded: `[Command: /${matched.command}] ${matched.template || matched.description}${rest ? `\n\nRequest: ${rest}` : ''}`
            };
        case 'prompt':
            return {
                matched,
                expanded: `[Prompt: ${matched.label}]\n${matched.template || matched.description}${rest ? `\n\nAdditional input: ${rest}` : ''}`
            };
    }
}
