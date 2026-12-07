import { test } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { discoverSlashCommands, expandSlashCommandPrompt } from '../modules/multiplayer/slash-catalog.js';

test('discoverSlashCommands discovers actions, workflows, prompts, skills, and agency agents without leaking paths', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-slash-cat-'));
  const workspaceDir = path.join(tmpRoot, 'my-repo');
  const workflowDir = path.join(workspaceDir, '.agent', 'workflows');
  const skillDir = path.join(tmpRoot, 'skills');

  try {
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'security-auditor'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'agency-code-reviewer'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'review'), { recursive: true }); // collides with built-in action

    fs.writeFileSync(
      path.join(workflowDir, 'deploy-check.md'),
      '---\ndescription: Verify build and tests before deploy\n---\n\n# Deploy Check\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(skillDir, 'security-auditor', 'SKILL.md'),
      '---\nname: security-auditor\ndescription: >\n  Audit code for OWASP security issues\n  and secrets.\n---\n# Security Auditor\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(skillDir, 'agency-code-reviewer', 'SKILL.md'),
      '---\nname: agency-code-reviewer\ndescription: Senior reviewer persona\n---\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(skillDir, 'review', 'SKILL.md'),
      '---\nname: review\ndescription: Duplicate review skill should be deduplicated\n---\n',
      'utf8'
    );

    const items = discoverSlashCommands({
      workspacePath: workspaceDir,
      workflowDirs: [workflowDir],
      skillDirs: [skillDir],
      prompts: [
        {
          id: 'p1',
          title: 'Bug Hunt',
          category: 'Debugging',
          description: 'Find root cause of failing test',
          template: 'Inspect {{target}} and find the root cause.'
        },
        {
          id: 'p2',
          title: 'Plan', // collides with built-in 'plan' action -> becomes 'prompt-plan'
          category: 'Planning',
          description: 'Custom plan prompt',
          template: 'Draft plan for {{feature}}'
        }
      ]
    });

    const byCmd = new Map(items.map((i) => [i.command, i]));

    assert.strictEqual(byCmd.get('review')?.kind, 'action');
    assert.strictEqual(byCmd.get('deploy-check')?.kind, 'workflow');
    assert.strictEqual(byCmd.get('deploy-check')?.description, 'Verify build and tests before deploy');
    assert.strictEqual(byCmd.get('bug-hunt')?.kind, 'prompt');
    assert.strictEqual(byCmd.get('bug-hunt')?.template, 'Inspect {{target}} and find the root cause.');
    assert.strictEqual(byCmd.get('prompt-plan')?.kind, 'prompt');
    assert.strictEqual(byCmd.get('security-auditor')?.kind, 'skill');
    assert.ok(byCmd.get('security-auditor')?.description.includes('OWASP security issues and secrets.'));
    assert.strictEqual(byCmd.get('agency-code-reviewer')?.kind, 'agency');

    const serialized = JSON.stringify(items);
    assert.ok(!serialized.includes(tmpRoot), 'Must not expose host filesystem paths');
    assert.ok(!serialized.includes(skillDir), 'Must not expose host skill directory paths');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('expandSlashCommandPrompt expands skill, agency, workflow, action, prompt, and leaves unknown commands untouched', () => {
  const catalog = discoverSlashCommands({
    workspacePath: os.tmpdir(),
    workflowDirs: [],
    skillDirs: [],
    prompts: [
      {
        id: 'p1',
        title: 'API Audit',
        category: 'Review',
        description: 'Audit endpoints',
        template: 'Check auth and validation on all API routes.'
      }
    ]
  });

  catalog.push(
    {
      command: 'security-auditor',
      label: 'Security Auditor',
      kind: 'skill',
      description: 'Security skill'
    },
    {
      command: 'agency-backend-architect',
      label: 'Backend Architect',
      kind: 'agency',
      description: 'Backend agent'
    },
    {
      command: 'ship-it',
      label: 'Ship It',
      kind: 'workflow',
      description: 'Release workflow'
    }
  );

  const skillRes = expandSlashCommandPrompt('/security-auditor check guest-server.ts', catalog);
  assert.strictEqual(skillRes.matched?.command, 'security-auditor');
  assert.ok(skillRes.expanded.includes('[Skill: security-auditor]'));
  assert.ok(skillRes.expanded.includes('check guest-server.ts'));

  const agencyRes = expandSlashCommandPrompt('/agency-backend-architect design cache', catalog);
  assert.strictEqual(agencyRes.matched?.kind, 'agency');
  assert.ok(agencyRes.expanded.includes('[Skill: agency-backend-architect]'));
  assert.ok(agencyRes.expanded.includes('design cache'));

  const wfRes = expandSlashCommandPrompt('/ship-it v1.4.1', catalog);
  assert.strictEqual(wfRes.matched?.kind, 'workflow');
  assert.ok(wfRes.expanded.includes('[Workflow: /ship-it]'));
  assert.ok(wfRes.expanded.includes('v1.4.1'));

  const actionRes = expandSlashCommandPrompt('/review src/auth.ts', catalog);
  assert.strictEqual(actionRes.matched?.kind, 'action');
  assert.ok(actionRes.expanded.includes('[Command: /review]'));
  assert.ok(actionRes.expanded.includes('Request: src/auth.ts'));

  const promptRes = expandSlashCommandPrompt('/api-audit focus on /room/*', catalog);
  assert.strictEqual(promptRes.matched?.kind, 'prompt');
  assert.ok(promptRes.expanded.includes('[Prompt: API Audit]'));
  assert.ok(promptRes.expanded.includes('Check auth and validation on all API routes.'));
  assert.ok(promptRes.expanded.includes('Additional input: focus on /room/*'));

  const unknownRes = expandSlashCommandPrompt('/unknown-cmd hello', catalog);
  assert.strictEqual(unknownRes.matched, undefined);
  assert.strictEqual(unknownRes.expanded, '/unknown-cmd hello');

  const plainRes = expandSlashCommandPrompt('just a normal prompt', catalog);
  assert.strictEqual(plainRes.matched, undefined);
  assert.strictEqual(plainRes.expanded, 'just a normal prompt');
});
