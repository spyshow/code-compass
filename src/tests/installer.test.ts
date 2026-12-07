import { test } from 'node:test';
import * as assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { installAntigravityPlugin } from '../installer.js';
import { PromptService } from '../modules/prompts/service.js';
import { PromptStorage } from '../modules/prompts/storage.js';

test('installAntigravityPlugin copies plugin files and registers plugin/sidecar in config.json', () => {
  const tmpConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-install-'));

  try {
    // Seed an existing user config to verify we preserve unrelated plugins and sidecars
    const existingConfigPath = path.join(tmpConfigRoot, 'config.json');
    fs.writeFileSync(
      existingConfigPath,
      JSON.stringify(
        {
          theme: 'dark',
          plugins: { 'other-plugin': { enabled: true } },
          sidecars: { 'other-plugin/pane': { schemaVersion: 1 } }
        },
        null,
        2
      ),
      'utf-8'
    );

    const res = installAntigravityPlugin({ configRoot: tmpConfigRoot });

    assert.strictEqual(res.dryRun, false);
    assert.ok(fs.existsSync(path.join(res.pluginTargetDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(res.pluginTargetDir, 'dist', 'cli.js')));
    assert.ok(fs.existsSync(path.join(res.pluginTargetDir, 'scripts', 'mcp-server.mjs')));
    assert.ok(fs.existsSync(path.join(res.pluginTargetDir, 'scripts', 'sidecar-server.mjs')));
    assert.ok(fs.existsSync(path.join(res.pluginTargetDir, 'sidecars', 'prompt_library', 'sidecar.json')));

    const updated = JSON.parse(fs.readFileSync(res.configPath, 'utf-8'));
    assert.strictEqual(updated.theme, 'dark');
    assert.strictEqual(updated.plugins['other-plugin'].enabled, true);
    assert.strictEqual(updated.plugins['code-compass'].enabled, true);
    assert.strictEqual(updated.sidecars['other-plugin/pane'].schemaVersion, 1);
    assert.strictEqual(updated.sidecars['code-compass/prompt_library'].projectId, 'default');
    assert.strictEqual(updated.sidecars['code-compass/prompt_library'].schemaVersion, 1);
  } finally {
    fs.rmSync(tmpConfigRoot, { recursive: true, force: true });
  }
});

test('installAntigravityPlugin dry-run previews paths without modifying disk', () => {
  const tmpConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-install-dry-'));

  try {
    const res = installAntigravityPlugin({ configRoot: tmpConfigRoot, dryRun: true });
    assert.strictEqual(res.dryRun, true);
    assert.ok(res.copiedEntries.includes('dist'));
    assert.ok(res.copiedEntries.includes('plugin.json'));
    assert.strictEqual(fs.existsSync(res.pluginTargetDir), false);
    assert.strictEqual(fs.existsSync(res.configPath), false);
  } finally {
    fs.rmSync(tmpConfigRoot, { recursive: true, force: true });
  }
});

test('installAntigravityPlugin rejects malformed existing config.json instead of overwriting it', () => {
  const tmpConfigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-install-bad-'));

  try {
    fs.writeFileSync(path.join(tmpConfigRoot, 'config.json'), '{ invalid json', 'utf-8');
    assert.throws(
      () => installAntigravityPlugin({ configRoot: tmpConfigRoot }),
      /invalid JSON/i
    );
  } finally {
    fs.rmSync(tmpConfigRoot, { recursive: true, force: true });
  }
});

test('community prompt packs are valid JSON and import cleanly via PromptService', async () => {
  const packsDir = path.resolve(process.cwd(), 'community-prompts');
  const packFiles = fs.readdirSync(packsDir).filter(f => f.endsWith('.json'));
  assert.ok(packFiles.length >= 2, 'Expected at least 2 starter community prompt packs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-packs-'));
  try {
    const storage = new PromptStorage(path.join(tmpDir, 'prompts.json'));
    const service = new PromptService(storage);

    for (const file of packFiles) {
      const raw = fs.readFileSync(path.join(packsDir, file), 'utf-8');
      const res = await service.importJson(raw, 'merge');
      assert.ok(res.imported >= 1, `Pack ${file} should import at least one prompt`);
    }

    const all = await service.listPrompts();
    assert.ok(all.some(p => p.id === 'owasp-api-security-review'));
    assert.ok(all.some(p => p.id === 'oss-release-changelog'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('plugin structure conforms to Google Antigravity Build Plugins specification', () => {
  const rootDir = process.cwd();

  // 1. plugin.json manifest validation
  const manifestPath = path.join(rootDir, 'plugin.json');
  assert.ok(fs.existsSync(manifestPath), 'plugin.json must exist at plugin root');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  assert.strictEqual(manifest.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
  assert.strictEqual(manifest.name, 'code-compass');
  assert.strictEqual(manifest.displayName, 'Code Compass');
  assert.doesNotMatch(manifest.name, /^(antigravity|gemini|claude|cursor)/i);
  assert.doesNotMatch(manifest.displayName, /^(antigravity|gemini|claude|cursor)/i);
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'plugin name must be lowercase kebab-case');
  assert.ok(typeof manifest.displayName === 'string' && manifest.displayName.length > 0);
  assert.ok(typeof manifest.description === 'string' && manifest.description.length > 0);
  assert.ok(typeof manifest.version === 'string' && manifest.version.length > 0);
  assert.ok(typeof manifest.logo === 'string' && fs.existsSync(path.join(rootDir, manifest.logo)), 'bundled logo must exist');
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
  assert.ok(manifest.author && (typeof manifest.author === 'string' || typeof manifest.author.name === 'string'));

  // 2. mcp_config.json & scripts/ validation
  const mcpConfigPath = path.join(rootDir, 'mcp_config.json');
  assert.ok(fs.existsSync(mcpConfigPath), 'mcp_config.json must exist at plugin root');
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf-8'));
  const serverEntry = mcpConfig.mcpServers?.['toolkit'];
  assert.ok(serverEntry, 'toolkit MCP server entry must exist');
  assert.strictEqual(serverEntry.command, 'node');
  assert.ok(
    Array.isArray(serverEntry.args) && serverEntry.args[0] === '${PLUGIN_ROOT}/scripts/mcp-server.mjs',
    'MCP server args should reference ${PLUGIN_ROOT}/scripts/mcp-server.mjs'
  );
  assert.ok(fs.existsSync(path.join(rootDir, 'scripts', 'mcp-server.mjs')));
  assert.ok(fs.existsSync(path.join(rootDir, 'scripts', 'sidecar-server.mjs')));

  // 3. skills/<skill-name>/SKILL.md frontmatter & folder alignment
  const skillsDir = path.join(rootDir, 'skills');
  const skillFolders = fs.readdirSync(skillsDir, { withFileTypes: true }).filter(d => d.isDirectory());
  assert.ok(skillFolders.length >= 3, 'Expected bundled skills in skills/');
  for (const folder of skillFolders) {
    const skillFile = path.join(skillsDir, folder.name, 'SKILL.md');
    assert.ok(fs.existsSync(skillFile), `Missing SKILL.md in skills/${folder.name}`);
    const content = fs.readFileSync(skillFile, 'utf-8');
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `Missing YAML frontmatter in skills/${folder.name}/SKILL.md`);
    const nameMatch = fmMatch[1].match(/^name:\s*(.+)$/m);
    assert.ok(nameMatch, `Missing name in skills/${folder.name}/SKILL.md`);
    assert.strictEqual(nameMatch[1].trim(), folder.name, `Skill name must match folder name (${folder.name})`);
    assert.match(fmMatch[1], /^description:/m, `Missing description in skills/${folder.name}/SKILL.md`);
  }

  // 4. rules/*.md frontmatter trigger validation
  const rulesDir = path.join(rootDir, 'rules');
  const ruleFiles = fs.readdirSync(rulesDir).filter(f => f.endsWith('.md'));
  assert.ok(ruleFiles.length >= 1, 'Expected at least 1 rule in rules/');
  for (const ruleFile of ruleFiles) {
    if (ruleFile === 'AGENTS.md' || ruleFile === 'GEMINI.md') continue;
    const content = fs.readFileSync(path.join(rulesDir, ruleFile), 'utf-8');
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `Named rule rules/${ruleFile} must include YAML frontmatter`);
    const triggerMatch = fmMatch[1].match(/^trigger:\s*(always_on|model_decision|glob|manual)\s*$/m);
    assert.ok(triggerMatch, `Named rule rules/${ruleFile} must set valid trigger`);
  }
});

test('scripts/mcp-server.mjs responds to MCP initialize and tools/list over stdio', async () => {
  const rootDir = process.cwd();
  const scriptPath = path.join(rootDir, 'scripts', 'mcp-server.mjs');

  const lines = await new Promise<string[]>((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for MCP server response. stderr=${stderr}`));
    }, 5000);

    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf-8');
      const parts = stdout.trim().split(/\r?\n/).filter(Boolean);
      if (parts.length >= 2) {
        clearTimeout(timer);
        child.stdin.end();
        resolve(parts);
      }
    });

    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });

    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf-8');
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
      }) + '\n'
    );
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  });

  const initRes = JSON.parse(lines[0]);
  const listRes = JSON.parse(lines[1]);
  assert.strictEqual(initRes.id, 1);
  assert.strictEqual(initRes.result.serverInfo.name, 'antigravity-toolkit');
  assert.strictEqual(listRes.id, 2);
  assert.strictEqual(listRes.result.tools.length, 28);
});
