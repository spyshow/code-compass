// State
let prompts = [];
let categories = [];
let tags = [];
let currentCategory = 'ALL';
let currentTag = null;
let favoriteOnly = false;
let searchQuery = '';
let activePromptForPaste = null;
let currentPasteValues = {};

// Active Workspace State
let currentWorkspace = '';
let currentWorkspaceName = '';
let resetProjectScopedState = null;

// DOM Elements
const promptsGrid = document.getElementById('prompts-grid');
const emptyState = document.getElementById('empty-state');
const searchInput = document.getElementById('search-input');
const searchClear = document.getElementById('search-clear');
const categoryPillsContainer = document.getElementById('category-pills');
const tagsBar = document.getElementById('tags-bar');
const tagsContainer = document.getElementById('tags-container');
const promptCountText = document.getElementById('prompt-count-text');
const toast = document.getElementById('toast');
const toastMessage = document.getElementById('toast-message');

// Modals
const pasteModal = document.getElementById('paste-modal');
const editModal = document.getElementById('edit-modal');
const importModal = document.getElementById('import-modal');
const workspaceModal = document.getElementById('workspace-modal');

// Workspace Helper Functions
function extractWorkspaceFromUri(uri) {
  if (!uri) return '';
  let s = decodeURIComponent(String(uri).trim());
  if (s.startsWith('file:///')) s = s.slice(8);
  else if (s.startsWith('file://')) s = s.slice(7);
  if (/^\/?[a-zA-Z]:[\\\/]/.test(s)) {
    if (s.startsWith('/')) s = s.slice(1);
    s = s.replace(/\//g, '\\');
  }
  return s;
}

function updateWorkspaceUI() {
  const globalWsName = document.getElementById('global-ws-name');
  const globalWsPath = document.getElementById('global-ws-path');
  const roadmapWsPath = document.getElementById('roadmap-ws-path');
  const ideationWsPath = document.getElementById('ideation-ws-path');
  const agencyWsPath = document.getElementById('agency-ws-path');

  const displayName = currentWorkspaceName || (currentWorkspace ? currentWorkspace.split(/[\\/]/).pop() : 'Default Workspace');
  const displayPath = currentWorkspace || 'Auto-detected';

  if (globalWsName) globalWsName.textContent = displayName;
  if (globalWsPath) {
    globalWsPath.textContent = displayPath;
    globalWsPath.title = displayPath;
  }
  if (roadmapWsPath) roadmapWsPath.textContent = displayPath;
  if (ideationWsPath) ideationWsPath.textContent = displayPath;
  if (agencyWsPath) agencyWsPath.textContent = displayPath;
}

async function setWorkspace(newWs, forceReload = false) {
  const normalized = extractWorkspaceFromUri(newWs);
  if (!normalized && !forceReload) return;

  const hasChanged = normalized !== currentWorkspace;
  if (hasChanged || forceReload) {
    currentWorkspace = normalized;
    currentWorkspaceName = normalized ? normalized.split(/[\\/]/).pop() : '';

    if (hasChanged && typeof resetProjectScopedState === 'function') {
      resetProjectScopedState();
    }

    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: currentWorkspace })
      });
      const data = await res.json();
      if (data && data.workspace) {
        currentWorkspace = data.workspace;
        currentWorkspaceName = data.name || data.workspace.split(/[\\/]/).pop();
      }
    } catch {}

    updateWorkspaceUI();
    reloadActiveTab();
  }
}

function reloadActiveTab() {
  const tabRoadmap = document.getElementById('tab-btn-roadmap');
  const tabIdeation = document.getElementById('tab-btn-ideation');
  const tabAgency = document.getElementById('tab-btn-agency');
  const tabMultiplayer = document.getElementById('tab-btn-multiplayer');

  if (tabRoadmap && tabRoadmap.classList.contains('active') && typeof loadRoadmapData === 'function') {
    loadRoadmapData();
  } else if (tabIdeation && tabIdeation.classList.contains('active') && typeof loadIdeationData === 'function') {
    loadIdeationData();
  } else if (tabAgency && tabAgency.classList.contains('active') && typeof loadAgencyData === 'function') {
    loadAgencyData();
  } else if (tabMultiplayer && tabMultiplayer.classList.contains('active') && typeof loadMultiplayerStatus === 'function') {
    loadMultiplayerStatus();
  }
}

// API Functions
async function api(path, options = {}) {
  try {
    let fullPath = path;
    if (currentWorkspace && !fullPath.includes('workspace=')) {
      const sep = fullPath.includes('?') ? '&' : '?';
      fullPath = `${fullPath}${sep}workspace=${encodeURIComponent(currentWorkspace)}`;
    }

    let finalOptions = { ...options };
    if (finalOptions.body && typeof finalOptions.body === 'string') {
      try {
        const parsed = JSON.parse(finalOptions.body);
        if (!parsed.workspacePath && !parsed.workspace && currentWorkspace) {
          parsed.workspacePath = currentWorkspace;
          parsed.workspace = currentWorkspace;
          finalOptions.body = JSON.stringify(parsed);
        }
      } catch {}
    }

    const res = await fetch(fullPath, {
      ...finalOptions,
      headers: {
        'Content-Type': 'application/json',
        ...(finalOptions.headers || {})
      }
    });
    return await res.json();
  } catch (err) {
    showToast(`Network error: ${err.message}`, 'error');
    throw err;
  }
}

async function loadData() {
  const [promptsRes, metaRes] = await Promise.all([
    api('/api/prompts'),
    api('/api/prompts/meta')
  ]);

  if (promptsRes.success) {
    prompts = promptsRes.prompts || [];
  }
  if (metaRes.success) {
    categories = metaRes.categories || [];
    tags = metaRes.tags || [];
  }

  renderCategories();
  renderTags();
  renderPrompts();
}

// Rendering
function renderCategories() {
  // Clear extra categories except 'All Prompts' and 'Favorites'
  const baseButtons = Array.from(categoryPillsContainer.querySelectorAll('.pill')).slice(0, 2);
  categoryPillsContainer.innerHTML = '';
  baseButtons.forEach(b => categoryPillsContainer.appendChild(b));

  categories.forEach(cat => {
    const btn = document.createElement('button');
    btn.className = `pill ${currentCategory === cat.name ? 'active' : ''}`;
    btn.textContent = `${cat.name} (${cat.count})`;
    btn.dataset.category = cat.name;
    categoryPillsContainer.appendChild(btn);
  });

  // Populate datalist in edit form
  const datalist = document.getElementById('category-suggestions');
  if (datalist) {
    datalist.innerHTML = categories.map(c => `<option value="${escapeHtml(c.name)}">`).join('');
  }
}

function renderTags() {
  if (tags.length === 0) {
    tagsBar.classList.add('hidden');
    return;
  }

  tagsBar.classList.remove('hidden');
  tagsContainer.innerHTML = tags.slice(0, 15).map(t => `
    <span class="tag-badge ${currentTag === t.name ? 'active' : ''}" data-tag="${escapeHtml(t.name)}">
      #${escapeHtml(t.name)} <small>(${t.count})</small>
    </span>
  `).join('');
}

function getFilteredPrompts() {
  return prompts.filter(p => {
    if (favoriteOnly && !p.favorite) return false;
    if (currentCategory !== 'ALL' && p.category.toLowerCase() !== currentCategory.toLowerCase()) return false;
    if (currentTag && !p.tags.some(t => t.toLowerCase() === currentTag.toLowerCase())) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const matchTitle = p.title.toLowerCase().includes(q);
      const matchDesc = p.description.toLowerCase().includes(q);
      const matchCat = p.category.toLowerCase().includes(q);
      const matchTags = p.tags.some(t => t.toLowerCase().includes(q));
      const matchTmpl = p.template.toLowerCase().includes(q);
      if (!matchTitle && !matchDesc && !matchCat && !matchTags && !matchTmpl) return false;
    }
    return true;
  });
}

function renderPrompts() {
  const filtered = getFilteredPrompts();

  promptCountText.textContent = `Showing ${filtered.length} of ${prompts.length} prompt${prompts.length === 1 ? '' : 's'}`;

  if (filtered.length === 0) {
    promptsGrid.innerHTML = '';
    emptyState.classList.remove('hidden');
    return;
  }

  emptyState.classList.add('hidden');
  promptsGrid.innerHTML = filtered.map(prompt => {
    const varsCount = prompt.variables ? prompt.variables.length : 0;
    const isFav = !!prompt.favorite;

    return `
      <div class="prompt-card" data-id="${escapeHtml(prompt.id)}">
        <div class="card-header">
          <div class="card-title-group">
            <span class="card-category-badge">${escapeHtml(prompt.category || 'General')}</span>
            <h3 class="card-title">${escapeHtml(prompt.title)}</h3>
          </div>
          <div class="card-actions">
            <button class="btn-icon btn-fav ${isFav ? 'favorite-active' : ''}" data-id="${escapeHtml(prompt.id)}" title="${isFav ? 'Unfavorite' : 'Favorite'}">
              ★
            </button>
            <button class="btn-icon btn-edit" data-id="${escapeHtml(prompt.id)}" title="Edit prompt">
              ✎
            </button>
            <button class="btn-icon btn-delete" data-id="${escapeHtml(prompt.id)}" title="Delete prompt">
              🗑
            </button>
          </div>
        </div>

        <p class="card-description">${escapeHtml(prompt.description || 'No description provided.')}</p>

        ${varsCount > 0 ? `
          <div class="card-variables-preview">
            ${prompt.variables.map(v => `<span class="var-chip" title="${escapeHtml(v.description || v.name)}">{{${escapeHtml(v.name)}}}</span>`).join('')}
          </div>
        ` : ''}

        <div class="card-footer">
          <div class="card-meta">
            ${prompt.usageCount > 0 ? `<span>Used ${prompt.usageCount} time${prompt.usageCount === 1 ? '' : 's'}</span> • ` : ''}
            <span>${varsCount} variable${varsCount === 1 ? '' : 's'}</span>
          </div>
          <button class="btn-paste" data-id="${escapeHtml(prompt.id)}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            Paste
          </button>
        </div>
      </div>
    `;
  }).join('');
}

// Paste & Variables Handling
function openPasteModal(prompt) {
  activePromptForPaste = prompt;
  currentPasteValues = {};

  document.getElementById('paste-modal-title').textContent = `Paste: ${prompt.title}`;
  document.getElementById('paste-modal-desc').textContent = prompt.description || 'Fill variables and copy to system clipboard.';

  const container = document.getElementById('variables-inputs-container');
  container.innerHTML = '';

  if (!prompt.variables || prompt.variables.length === 0) {
    container.innerHTML = `<p style="color: var(--text-secondary); font-size: 0.9rem;">This prompt has no dynamic variables. Ready to copy!</p>`;
  } else {
    prompt.variables.forEach(v => {
      const defaultValue = v.defaultValue || '';
      currentPasteValues[v.name] = defaultValue;

      const group = document.createElement('div');
      group.className = 'form-group var-input-group';
      group.innerHTML = `
        <label for="var-input-${v.name}">
          <span class="var-name-tag">{{${escapeHtml(v.name)}}}</span>
          ${v.required ? '<span class="var-required-indicator">Required</span>' : ''}
        </label>
        <input type="text" id="var-input-${v.name}" data-var="${escapeHtml(v.name)}" value="${escapeHtml(defaultValue)}" placeholder="${escapeHtml(v.description || v.name)}">
      `;
      container.appendChild(group);

      const input = group.querySelector('input');
      input.addEventListener('input', (e) => {
        currentPasteValues[v.name] = e.target.value;
        updatePreview();
      });
    });
  }

  updatePreview();
  pasteModal.classList.remove('hidden');
}

function updatePreview() {
  if (!activePromptForPaste) return;

  let text = activePromptForPaste.template;
  const regex = /\{\{\s*([a-zA-Z0-9_-]+)(?::([^}]*))?\s*\}\}/g;

  text = text.replace(regex, (match, varName, inlineDefault) => {
    const val = currentPasteValues[varName];
    if (val !== undefined && val !== '') return val;
    if (inlineDefault !== undefined && inlineDefault !== '') return inlineDefault;
    return match;
  });

  const previewBox = document.getElementById('preview-box');
  previewBox.textContent = text;
  document.getElementById('preview-char-count').textContent = `${text.length} characters`;
}

async function executePaste(promptId, variables = {}) {
  try {
    const res = await api(`/api/prompts/${encodeURIComponent(promptId)}/paste`, {
      method: 'POST',
      body: JSON.stringify({ variables })
    });

    if (res.success) {
      // Also write directly in browser/system clipboard as secondary guarantee
      if (res.result && res.result.rendered) {
        await copyTextToClipboard(res.result.rendered);
      }

      showToast(`Copied "${res.result.title}" to clipboard! Ready to paste.`, 'success');
      pasteModal.classList.add('hidden');
      await loadData();
    } else {
      showToast(`Error: ${res.error}`, 'error');
    }
  } catch (err) {
    showToast(`Paste failed: ${err.message}`, 'error');
  }
}

// Edit & Create Form Handling
function openEditModal(prompt = null) {
  const form = document.getElementById('prompt-form');
  form.reset();

  if (prompt) {
    document.getElementById('edit-modal-title').textContent = 'Edit Prompt';
    document.getElementById('form-prompt-id').value = prompt.id;
    document.getElementById('form-title').value = prompt.title;
    document.getElementById('form-category').value = prompt.category || '';
    document.getElementById('form-tags').value = (prompt.tags || []).join(', ');
    document.getElementById('form-description').value = prompt.description || '';
    document.getElementById('form-template').value = prompt.template;
  } else {
    document.getElementById('edit-modal-title').textContent = 'Create New Prompt';
    document.getElementById('form-prompt-id').value = '';
    document.getElementById('form-category').value = currentCategory !== 'ALL' ? currentCategory : '';
    document.getElementById('form-tags').value = currentTag ? currentTag : '';
  }

  updateDetectedVarsPill();
  editModal.classList.remove('hidden');
}

function updateDetectedVarsPill() {
  const template = document.getElementById('form-template').value;
  const regex = /\{\{\s*([a-zA-Z0-9_-]+)(?::([^}]*))?\s*\}\}/g;
  const vars = new Set();
  let match;
  while ((match = regex.exec(template)) !== null) {
    vars.add(match[1]);
  }
  const pill = document.getElementById('detected-vars-pill');
  pill.textContent = `${vars.size} variable${vars.size === 1 ? '' : 's'} detected: ${Array.from(vars).map(v => '{{' + v + '}}').join(', ')}`;
}

// Toast
function showToast(msg, type = 'info', persistent = false) {
  toastMessage.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(toast._timer);
  if (!persistent) {
    toast._timer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 3500);
  }
}

// Cross-environment clipboard copy (works in sandboxed sidecar iframes via backend OS clipboard bridge + browser fallbacks)
async function copyTextToClipboard(text) {
  if (!text) return false;

  let serverCopied = false;
  try {
    const res = await fetch('/api/clipboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: String(text) })
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success) serverCopied = true;
    }
  } catch {}

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(String(text));
      return true;
    } catch {}
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) return true;
  } catch {}

  return serverCopied;
}

function flashButtonCopied(btn, copiedLabel = '✅ Copied!') {
  if (!btn || btn._copyTimer) return;
  const originalHtml = btn.innerHTML;
  btn.innerHTML = copiedLabel;
  btn.disabled = true;
  btn._copyTimer = setTimeout(() => {
    btn.innerHTML = originalHtml;
    btn.disabled = false;
    btn._copyTimer = null;
  }, 1800);
}

// Utility
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function initWorkspaceDetection(interactive = false) {
  const urlParams = new URLSearchParams(window.location.search);
  const convId = urlParams.get('conversationId') || '';
  const wsParam = urlParams.get('workspace') || '';

  if (wsParam) {
    await setWorkspace(wsParam);
    if (interactive) showToast(`Synced project: ${currentWorkspaceName}`, 'success');
    return;
  }

  if (window.sidecar && typeof window.sidecar.getWorkspaceUris === 'function') {
    try {
      const uris = await window.sidecar.getWorkspaceUris();
      if (uris && uris.length > 0) {
        await setWorkspace(uris[0]);
        if (interactive) showToast(`Synced project: ${currentWorkspaceName}`, 'success');
        return;
      }
    } catch (e) {
      console.warn('getWorkspaceUris error:', e);
    }
  }

  try {
    const q = convId ? `?conversationId=${encodeURIComponent(convId)}` : '';
    const res = await fetch(`/api/workspace${q}`);
    const data = await res.json();
    if (data && data.workspace) {
      await setWorkspace(data.workspace);
      if (interactive) showToast(`Synced project: ${currentWorkspaceName}`, 'success');
      return;
    }
  } catch (e) {
    console.warn('fetch /api/workspace error:', e);
  }

  if (interactive) {
    showToast(`Current project: ${currentWorkspaceName || 'Default'}`, 'info');
  }
}

// Event Listeners
document.addEventListener('DOMContentLoaded', async () => {
  await initWorkspaceDetection();
  loadData();

  // Listen to workspace-change events from host IDE
  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris) => {
      if (uris && uris.length > 0) {
        setWorkspace(uris[0], true);
      }
    });
  }

  window.addEventListener('message', (event) => {
    if (event.data?.type === 'workspace-change') {
      const uris = event.data.payload?.workspaceUris || [];
      if (uris && uris.length > 0) {
        setWorkspace(uris[0], true);
      }
    }
  });

  // Workspace Switcher UI Handlers
  const btnDetectWs = document.getElementById('btn-detect-ws');
  const btnSwitchWs = document.getElementById('btn-switch-ws');
  const inputWorkspacePath = document.getElementById('input-workspace-path');
  const btnConfirmSwitchWs = document.getElementById('btn-confirm-switch-ws');
  const wsModalClose = document.getElementById('workspace-modal-close');
  const wsModalCancel = document.getElementById('workspace-modal-cancel');

  if (btnDetectWs) {
    btnDetectWs.addEventListener('click', () => initWorkspaceDetection(true));
  }

  if (btnSwitchWs) {
    btnSwitchWs.addEventListener('click', () => {
      if (inputWorkspacePath) {
        inputWorkspacePath.value = currentWorkspace;
      }
      if (workspaceModal) {
        workspaceModal.classList.remove('hidden');
      }
    });
  }

  if (wsModalClose) {
    wsModalClose.addEventListener('click', () => {
      if (workspaceModal) workspaceModal.classList.add('hidden');
    });
  }

  if (wsModalCancel) {
    wsModalCancel.addEventListener('click', () => {
      if (workspaceModal) workspaceModal.classList.add('hidden');
    });
  }

  if (btnConfirmSwitchWs) {
    btnConfirmSwitchWs.addEventListener('click', async () => {
      const val = (inputWorkspacePath?.value || '').trim();
      if (!val) {
        showToast('Please enter a valid project directory path', 'error');
        return;
      }
      await setWorkspace(val, true);
      if (workspaceModal) workspaceModal.classList.add('hidden');
      showToast(`Switched active project to: ${currentWorkspaceName}`, 'success');
    });
  }

  // Search
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value.trim();
    searchClear.classList.toggle('hidden', !searchQuery);
    renderPrompts();
  });

  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchQuery = '';
    searchClear.classList.add('hidden');
    renderPrompts();
    searchInput.focus();
  });

  // Hotkey Ctrl+K for search
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  // Category filter
  categoryPillsContainer.addEventListener('click', (e) => {
    const pill = e.target.closest('.pill');
    if (!pill) return;

    categoryPillsContainer.querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');

    if (pill.dataset.favorite === 'true') {
      favoriteOnly = true;
      currentCategory = 'ALL';
    } else {
      favoriteOnly = false;
      currentCategory = pill.dataset.category || 'ALL';
    }
    renderPrompts();
  });

  // Tags filter
  tagsContainer.addEventListener('click', (e) => {
    const tagBadge = e.target.closest('.tag-badge');
    if (!tagBadge) return;

    const clickedTag = tagBadge.dataset.tag;
    if (currentTag === clickedTag) {
      currentTag = null;
    } else {
      currentTag = clickedTag;
    }
    renderTags();
    renderPrompts();
  });

  // Prompts Grid Delegated Actions
  promptsGrid.addEventListener('click', async (e) => {
    const card = e.target.closest('.prompt-card');
    if (!card) return;
    const promptId = card.dataset.id;
    const prompt = prompts.find(p => p.id === promptId);
    if (!prompt) return;

    // Paste button
    if (e.target.closest('.btn-paste')) {
      if (prompt.variables && prompt.variables.length > 0) {
        openPasteModal(prompt);
      } else {
        await executePaste(prompt.id);
      }
      return;
    }

    // Favorite button
    if (e.target.closest('.btn-fav')) {
      const res = await api(`/api/prompts/${encodeURIComponent(prompt.id)}/favorite`, { method: 'POST' });
      if (res.success) {
        prompt.favorite = res.prompt.favorite;
        renderPrompts();
        showToast(prompt.favorite ? `Favorited "${prompt.title}"` : `Removed "${prompt.title}" from favorites`);
      }
      return;
    }

    // Edit button
    if (e.target.closest('.btn-edit')) {
      openEditModal(prompt);
      return;
    }

    // Delete button
    if (e.target.closest('.btn-delete')) {
      if (confirm(`Are you sure you want to delete "${prompt.title}"?`)) {
        const res = await api(`/api/prompts/${encodeURIComponent(prompt.id)}`, { method: 'DELETE' });
        if (res.success) {
          showToast(`Deleted "${prompt.title}"`);
          await loadData();
        }
      }
      return;
    }
  });

  // Paste Modal Actions
  document.getElementById('paste-modal-close').addEventListener('click', () => pasteModal.classList.add('hidden'));
  document.getElementById('paste-modal-cancel').addEventListener('click', () => pasteModal.classList.add('hidden'));
  document.getElementById('btn-confirm-paste').addEventListener('click', () => {
    if (activePromptForPaste) {
      executePaste(activePromptForPaste.id, currentPasteValues);
    }
  });

  // Edit / Create Form Actions
  document.getElementById('btn-new-prompt').addEventListener('click', () => openEditModal());
  document.getElementById('btn-empty-create').addEventListener('click', () => openEditModal());
  document.getElementById('edit-modal-close').addEventListener('click', () => editModal.classList.add('hidden'));
  document.getElementById('edit-modal-cancel').addEventListener('click', () => editModal.classList.add('hidden'));
  document.getElementById('form-template').addEventListener('input', updateDetectedVarsPill);

  document.getElementById('btn-save-prompt').addEventListener('click', async (e) => {
    e.preventDefault();
    const id = document.getElementById('form-prompt-id').value;
    const title = document.getElementById('form-title').value.trim();
    const category = document.getElementById('form-category').value.trim() || 'General';
    const tagsStr = document.getElementById('form-tags').value;
    const tags = tagsStr ? tagsStr.split(',').map(s => s.trim()).filter(Boolean) : [];
    const description = document.getElementById('form-description').value.trim();
    const template = document.getElementById('form-template').value;

    if (!title || !template) {
      showToast('Title and Template are required fields.', 'error');
      return;
    }

    const payload = { id: id || undefined, title, category, tags, description, template };
    const res = await api('/api/prompts', {
      method: 'POST',
      body: JSON.stringify(payload)
    });

    if (res.success) {
      showToast(`Prompt "${title}" saved!`, 'success');
      editModal.classList.add('hidden');
      await loadData();
    } else {
      showToast(`Failed to save: ${res.error}`, 'error');
    }
  });

  // Export
  document.getElementById('btn-export').addEventListener('click', async () => {
    const data = await api('/api/prompts/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `antigravity-prompts-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Prompt library exported successfully!');
  });

  // Import
  document.getElementById('btn-import').addEventListener('click', () => {
    document.getElementById('import-json-text').value = '';
    importModal.classList.remove('hidden');
  });
  document.getElementById('import-modal-close').addEventListener('click', () => importModal.classList.add('hidden'));
  document.getElementById('import-modal-cancel').addEventListener('click', () => importModal.classList.add('hidden'));
  document.getElementById('btn-confirm-import').addEventListener('click', async () => {
    const raw = document.getElementById('import-json-text').value.trim();
    if (!raw) {
      showToast('Please paste valid JSON', 'error');
      return;
    }
    const mode = document.querySelector('input[name="import-mode"]:checked').value;
    try {
      const parsed = JSON.parse(raw);
      const res = await api('/api/prompts/import', {
        method: 'POST',
        body: JSON.stringify({ prompts: parsed, mode })
      });
      if (res.success) {
        showToast(`Imported ${res.imported} prompt(s)! Total: ${res.total}`);
        importModal.classList.add('hidden');
        await loadData();
      }
    } catch (e) {
      showToast('Invalid JSON format: ' + e.message, 'error');
    }
  });

  // ==========================================================================
  // TAB NAVIGATION & MODULE INITIALIZATION
  // ==========================================================================
  const tabPrompts = document.getElementById('tab-btn-prompts');
  const tabRoadmap = document.getElementById('tab-btn-roadmap');
  const tabIdeation = document.getElementById('tab-btn-ideation');
  const tabAgency = document.getElementById('tab-btn-agency');
  const tabMultiplayer = document.getElementById('tab-btn-multiplayer');
  const viewPrompts = document.getElementById('view-prompts');
  const viewRoadmap = document.getElementById('view-roadmap');
  const viewIdeation = document.getElementById('view-ideation');
  const viewAgency = document.getElementById('view-agency');
  const viewMultiplayer = document.getElementById('view-multiplayer');
  const promptHeaderActions = document.getElementById('prompt-header-actions');

  function switchTab(target) {
    tabPrompts.classList.toggle('active', target === 'prompts');
    tabRoadmap.classList.toggle('active', target === 'roadmap');
    tabIdeation.classList.toggle('active', target === 'ideation');
    if (tabAgency) tabAgency.classList.toggle('active', target === 'agency');
    if (tabMultiplayer) tabMultiplayer.classList.toggle('active', target === 'multiplayer');

    viewPrompts.classList.toggle('hidden', target !== 'prompts');
    viewRoadmap.classList.toggle('hidden', target !== 'roadmap');
    viewIdeation.classList.toggle('hidden', target !== 'ideation');
    if (viewAgency) viewAgency.classList.toggle('hidden', target !== 'agency');
    if (viewMultiplayer) viewMultiplayer.classList.toggle('hidden', target !== 'multiplayer');

    promptHeaderActions.classList.toggle('hidden', target !== 'prompts');

    if (target === 'roadmap') {
      loadRoadmapData();
    } else if (target === 'ideation') {
      loadIdeationData();
    } else if (target === 'agency') {
      loadAgencyData();
    } else if (target === 'multiplayer') {
      loadMultiplayerStatus();
    }
  }

  tabPrompts.addEventListener('click', () => switchTab('prompts'));
  tabRoadmap.addEventListener('click', () => switchTab('roadmap'));
  tabIdeation.addEventListener('click', () => switchTab('ideation'));
  if (tabAgency) tabAgency.addEventListener('click', () => switchTab('agency'));
  if (tabMultiplayer) tabMultiplayer.addEventListener('click', () => switchTab('multiplayer'));

  // ==========================================================================
  // ROADMAP LOGIC & EVENT HANDLERS
  // ==========================================================================
  let roadmapData = null;
  let discoveryData = null;
  let competitorData = null;
  let activeMoscowFilter = 'ALL';

  async function loadRoadmapData() {
    try {
      const res = await api('/api/roadmap');
      if (res) {
        discoveryData = res.discovery;
        competitorData = res.competitors;
        roadmapData = res.roadmap;

        renderDiscoveryCard(discoveryData);
        renderCompetitorCard(competitorData);
        renderRoadmapBoard(roadmapData);
      }
    } catch (e) {
      console.warn('Roadmap initial load error:', e);
    }
  }

  function renderDiscoveryCard(discovery) {
    const badge = document.getElementById('discovery-type-badge');
    const container = document.getElementById('discovery-card-content');

    if (!discovery) {
      badge.textContent = 'Not Scanned';
      badge.className = 'badge';
      container.innerHTML = `
        <p class="text-muted">Repository not yet scanned. Click <b>"1. Scan Project"</b> above to auto-detect tech stack, personas, and problem statement.</p>
      `;
      return;
    }

    badge.textContent = discovery.projectType.toUpperCase();
    badge.className = 'badge badge-accent';

    const techChips = [
      discovery.techStack.primaryLanguage,
      ...discovery.techStack.frameworks,
      ...discovery.techStack.tools
    ].filter(Boolean).map(t => `<span class="chip">${escapeHtml(t)}</span>`).join('');

    const existingList = (discovery.currentState?.existingFeatures || []).slice(0, 6)
      .map(f => `<li>${escapeHtml(f)}</li>`).join('');

    const gapsList = (discovery.currentState?.knownGaps || []).slice(0, 4)
      .map(g => `<li>${escapeHtml(g)}</li>`).join('');

    container.innerHTML = `
      <div class="intel-field">
        <div class="intel-label">Project & Tech Stack</div>
        <div class="intel-value"><b>${escapeHtml(discovery.projectName)}</b></div>
        <div class="chips-list">${techChips}</div>
      </div>
      <div class="intel-field">
        <div class="intel-label">Target Audience Persona</div>
        <div class="intel-value">${escapeHtml(discovery.targetAudience.primaryPersona)}</div>
      </div>
      <div class="intel-field">
        <div class="intel-label">Product Vision & Problem Statement</div>
        <div class="intel-value"><em>"${escapeHtml(discovery.productVision.oneLiner)}"</em></div>
      </div>
      ${existingList ? `
      <div class="intel-field">
        <div class="intel-label">Implemented Functions & Capabilities (Detected in Code)</div>
        <ul style="padding-left: 18px; font-size: 0.78rem; color: var(--text-secondary);">${existingList}</ul>
      </div>
      ` : ''}
      <div class="intel-field">
        <div class="intel-label">Missing Capabilities & New Feature Opportunities</div>
        <ul style="padding-left: 18px; font-size: 0.8rem; color: var(--text-muted);">${gapsList}</ul>
      </div>
    `;
  }

  function renderCompetitorCard(comp) {
    const badge = document.getElementById('competitor-count-badge');
    const container = document.getElementById('competitor-card-content');

    if (!comp || !comp.competitors || comp.competitors.length === 0) {
      badge.textContent = '0 Competitors';
      badge.className = 'badge';
      container.innerHTML = `
        <p class="text-muted">No competitor analysis loaded. Click <b>"2. Analyze Competitors"</b> to extract market flaws and differentiation gaps.</p>
      `;
      return;
    }

    badge.textContent = `${comp.competitors.length} Competitors Mapped`;
    badge.className = 'badge badge-amber';

    let html = '';
    for (const c of comp.competitors.slice(0, 3)) {
      const flaws = c.painPoints.slice(0, 2).map(p => `
        <div class="pain-point-item">
          <div class="pain-point-header">
            <span class="severity-${p.severity}">[${p.severity.toUpperCase()} IMPACT] ${escapeHtml(p.source)}</span>
            <span style="font-size: 0.7rem; color: #94a3b8;">${p.id}</span>
          </div>
          <div>${escapeHtml(p.description)}</div>
          <div style="font-size: 0.74rem; color: #34d399; margin-top: 3px;">💡 Opportunity: ${escapeHtml(p.opportunity)}</div>
        </div>
      `).join('');

      html += `
        <div class="competitor-item">
          <div class="competitor-header">
            <span class="competitor-name">${escapeHtml(c.name)}</span>
            <span class="badge" style="font-size: 0.7rem;">${c.relevance.toUpperCase()} RELEVANCE</span>
          </div>
          <div class="competitor-position">${escapeHtml(c.marketPosition)}</div>
          ${flaws}
        </div>
      `;
    }

    if (comp.marketGaps && comp.marketGaps.length > 0) {
      const topGap = comp.marketGaps[0];
      html += `
        <div class="market-gap-banner">
          <b>🎯 Top Market Differentiator:</b> ${escapeHtml(topGap.description)}
        </div>
      `;
    }

    container.innerHTML = html;
  }

  function renderRoadmapBoard(roadmap) {
    const summaryText = document.getElementById('roadmap-summary-text');
    const container = document.getElementById('roadmap-phases-container');

    if (!roadmap || !roadmap.phases || roadmap.phases.length === 0) {
      summaryText.textContent = 'No roadmap generated yet.';
      container.innerHTML = `
        <div class="empty-state">
          <h3>No Roadmap Generated</h3>
          <p>Click <b>"3. Generate Roadmap"</b> to synthesize project discovery & competitor analysis into a phased MoSCoW plan.</p>
        </div>
      `;
      return;
    }

    const filteredFeatures = activeMoscowFilter === 'ALL'
      ? roadmap.features
      : roadmap.features.filter(f => f.priority.toLowerCase() === activeMoscowFilter.toLowerCase());

    const mustCount = roadmap.features.filter(f => f.priority === 'must').length;
    const completedCount = roadmap.features.filter(f => f.status === 'completed').length;
    const progressPercent = Math.round((completedCount / roadmap.features.length) * 100);

    summaryText.innerHTML = `
      <b>${roadmap.features.length} Features</b> (${completedCount} completed, ${mustCount} MVP Must-Haves) &bull; 
      Overall Progress: <b>${progressPercent}%</b>
    `;

    let html = '';

    for (const phase of roadmap.phases) {
      const phaseFeatures = filteredFeatures.filter(f => f.phaseId === phase.id);
      const allPhaseFeatures = roadmap.features.filter(f => f.phaseId === phase.id);
      const phaseCompleted = allPhaseFeatures.filter(f => f.status === 'completed').length;
      const phasePercent = allPhaseFeatures.length > 0
        ? Math.round((phaseCompleted / allPhaseFeatures.length) * 100)
        : 0;

      if (phaseFeatures.length === 0 && activeMoscowFilter !== 'ALL') {
        continue; // Skip phases with 0 features matching filter
      }

      const featuresHtml = phaseFeatures.map(feat => {
        const priorityClass = `moscow-${feat.priority}`;
        const storiesHtml = feat.userStories.map(s => `<div class="user-story-quote">"${escapeHtml(s)}"</div>`).join('');
        const criteriaHtml = feat.acceptanceCriteria.map(c => `
          <li class="criteria-item">
            <span class="criteria-bullet">✔</span>
            <span>${escapeHtml(c)}</span>
          </li>
        `).join('');

        const competitorTags = (feat.competitorInsightIds || []).map(id => `
          <span class="tag-competitor">Solves ${id}</span>
        `).join('');

        return `
          <div class="feature-item-card" id="card-${feat.id}">
            <div class="feature-top-row">
              <span class="moscow-tag ${priorityClass}">${feat.priority.toUpperCase()}</span>
              <select class="feature-status-select" data-feature-id="${feat.id}">
                <option value="idea" ${feat.status === 'idea' ? 'selected' : ''}>Idea</option>
                <option value="planned" ${feat.status === 'planned' ? 'selected' : ''}>Planned</option>
                <option value="in_progress" ${feat.status === 'in_progress' ? 'selected' : ''}>In Progress</option>
                <option value="completed" ${feat.status === 'completed' ? 'selected' : ''}>Completed</option>
              </select>
            </div>
            <div class="feature-title">[${feat.id}] ${escapeHtml(feat.title)}</div>
            <div class="feature-desc">${escapeHtml(feat.description)}</div>
            ${storiesHtml}
            <div style="font-size: 0.75rem; text-transform: uppercase; color: var(--text-muted); margin-top: 4px;">Acceptance Criteria</div>
            <ul class="criteria-list">${criteriaHtml}</ul>
            <div class="feature-tags-row">
              <span class="badge" style="font-size: 0.7rem;">Effort: ${feat.complexity}</span>
              <span class="badge" style="font-size: 0.7rem;">Impact: ${feat.impact}</span>
              ${competitorTags}
            </div>
            <div class="feature-footer-actions">
              <button class="btn-feature-prompt" data-feature-id="${feat.id}" title="Copy AI Pair Programmer prompt to implement this feature">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                Copy Prompt for Feature
              </button>
              <button class="btn-feature-delete" data-delete-feature-id="${feat.id}" title="Delete this feature from roadmap">
                🗑️ Delete
              </button>
            </div>
          </div>
        `;
      }).join('');

      html += `
        <div class="phase-card">
          <div class="phase-header">
            <div>
              <div class="phase-title">${escapeHtml(phase.name)}</div>
              <div class="phase-desc">${escapeHtml(phase.description)}</div>
            </div>
            <div class="phase-progress-wrapper">
              <span class="phase-progress-text">${phasePercent}% Done</span>
              <div class="progress-track">
                <div class="progress-fill" style="width: ${phasePercent}%;"></div>
              </div>
            </div>
          </div>
          <div class="features-grid">
            ${featuresHtml || '<p class="text-muted">No features in this phase match current filter.</p>'}
          </div>
        </div>
      `;
    }

    container.innerHTML = html;

    // Attach feature status change listeners
    container.querySelectorAll('.feature-status-select').forEach(sel => {
      sel.addEventListener('change', async (e) => {
        const featId = e.target.getAttribute('data-feature-id');
        const newStatus = e.target.value;
        try {
          const updatedRoadmap = await api('/api/roadmap/feature/status', {
            method: 'POST',
            body: JSON.stringify({ featureId: featId, status: newStatus })
          });
          if (updatedRoadmap) {
            roadmapData = updatedRoadmap;
            showToast(`Feature ${featId} set to "${newStatus}"!`);
            renderRoadmapBoard(roadmapData);
          }
        } catch (err) {
          showToast(`Failed to update status: ${err.message}`, 'error');
        }
      });
    });

    // Attach "Copy Prompt for Feature" listeners
    container.querySelectorAll('.btn-feature-prompt').forEach(btn => {
      btn.addEventListener('click', async () => {
        const featId = btn.getAttribute('data-feature-id');
        const feat = roadmap.features.find(f => f.id === featId);
        if (!feat) return;

        const promptText = generatePromptForFeature(feat, roadmap);
        const ok = await copyTextToClipboard(promptText);
        if (ok) {
          flashButtonCopied(btn, '✅ Copied Prompt!');
          showToast(`📋 Copied implementation prompt for [${feat.id}] ${feat.title}!`, 'success');
        } else {
          showToast('Failed to copy to clipboard', 'error');
        }
      });
    });

    // Attach "Delete Feature" listeners
    container.querySelectorAll('.btn-feature-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const featId = btn.getAttribute('data-delete-feature-id');
        if (!featId) return;
        btn.disabled = true;
        try {
          const updatedRoadmap = await api('/api/roadmap/feature/delete', {
            method: 'POST',
            body: JSON.stringify({ featureId: featId })
          });
          if (updatedRoadmap && !updatedRoadmap.error) {
            roadmapData = updatedRoadmap;
            showToast(`🗑️ Deleted feature [${featId}] from roadmap.`, 'success');
            renderRoadmapBoard(roadmapData);
          } else {
            throw new Error(updatedRoadmap?.error || 'Failed to delete feature');
          }
        } catch (err) {
          btn.disabled = false;
          showToast(`Failed to delete feature: ${err.message}`, 'error');
        }
      });
    });
  }

  function generatePromptForFeature(feat, roadmap) {
    return `### Antigravity Task: Implement [${feat.id}] ${feat.title}

**Context:**
Project: ${roadmap.projectName}
Vision: ${roadmap.vision}
Priority: ${feat.priority.toUpperCase()} (MoSCoW)
Phase: ${feat.phaseId}

**Feature Description:**
${feat.description}

**Rationale:**
${feat.rationale}

**User Story:**
${feat.userStories.map(s => `- "${s}"`).join('\n')}

**Acceptance Criteria:**
${feat.acceptanceCriteria.map(c => `- [ ] ${c}`).join('\n')}

**Instructions:**
Please inspect the current codebase, write clean and modular code fulfilling all acceptance criteria above, provide automated unit tests, and confirm that all existing and new tests pass.`;
  }

  // MoSCoW Filter Buttons
  document.querySelectorAll('#moscow-pills button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#moscow-pills button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeMoscowFilter = btn.getAttribute('data-moscow');
      renderRoadmapBoard(roadmapData);
    });
  });

  function showRoadmapLoadingBanner(message) {
    const summaryText = document.getElementById('roadmap-summary-text');
    if (summaryText) summaryText.textContent = message;
    const container = document.getElementById('roadmap-phases-container');
    if (container) {
      const existingBanner = document.getElementById('roadmap-loading-banner');
      if (existingBanner) existingBanner.remove();
      const banner = document.createElement('div');
      banner.id = 'roadmap-loading-banner';
      banner.style.cssText = 'padding: 14px 16px; margin-bottom: 12px; border-radius: 8px; background: rgba(99, 102, 241, 0.14); border: 1px solid rgba(99, 102, 241, 0.4); color: var(--text-primary); font-weight: 500; display: flex; align-items: center; gap: 10px;';
      banner.innerHTML = `<span style="display:inline-block; animation: pulse 1.2s infinite;">⏳</span> <span>${escapeHtml(message)}</span>`;
      container.prepend(banner);
    }
  }

  // Action Buttons
  const btnRunDiscovery = document.getElementById('btn-run-discovery');
  const btnRunCompetitors = document.getElementById('btn-run-competitors');
  const btnRunGenerate = document.getElementById('btn-run-generate');
  const btnExportMarkdown = document.getElementById('btn-export-markdown');

  btnRunDiscovery.addEventListener('click', async () => {
    const origHtml = btnRunDiscovery.innerHTML;
    btnRunDiscovery.disabled = true;
    btnRunDiscovery.textContent = '⏳ Scanning...';
    showRoadmapLoadingBanner('Scanning active project code & synthesizing roadmap...');
    showToast('⏳ Scanning active project code & generating new feature suggestions...', 'info', true);
    try {
      const res = await api('/api/roadmap/discovery', { method: 'POST' });
      if (res && res.error) throw new Error(res.error);
      discoveryData = res;
      if (res && res._competitors) competitorData = res._competitors;
      if (res && res._roadmap) roadmapData = res._roadmap;
      renderDiscoveryCard(discoveryData);
      renderCompetitorCard(competitorData);
      renderRoadmapBoard(roadmapData);
      await loadRoadmapData();
      showToast(`✅ Code scan & roadmap complete for ${discoveryData?.projectName || currentWorkspaceName}!`, 'success');
    } catch (err) {
      renderRoadmapBoard(roadmapData);
      showToast(`Scan failed: ${err.message}`, 'error');
    } finally {
      btnRunDiscovery.disabled = false;
      btnRunDiscovery.innerHTML = origHtml;
    }
  });

  btnRunCompetitors.addEventListener('click', async () => {
    const origHtml = btnRunCompetitors.innerHTML;
    btnRunCompetitors.disabled = true;
    btnRunCompetitors.textContent = '⏳ Analyzing...';
    showToast('⏳ Analyzing competitors and user pain points...', 'info', true);
    try {
      const res = await api('/api/roadmap/competitors', { method: 'POST' });
      if (res && res.error) throw new Error(res.error);
      competitorData = res;
      renderCompetitorCard(competitorData);
      const detailsIntel = document.getElementById('details-intel');
      if (detailsIntel) detailsIntel.open = true;
      showToast('✅ Competitor intelligence analyzed!', 'success');
    } catch (err) {
      showToast(`Competitor analysis failed: ${err.message}`, 'error');
    } finally {
      btnRunCompetitors.disabled = false;
      btnRunCompetitors.innerHTML = origHtml;
    }
  });

  btnRunGenerate.addEventListener('click', async () => {
    const origHtml = btnRunGenerate.innerHTML;
    btnRunGenerate.disabled = true;
    btnRunGenerate.textContent = '⏳ Generating Roadmap...';
    showRoadmapLoadingBanner('Analyzing project codebase & generating strategic MoSCoW roadmap...');
    showToast('⏳ Generating strategic MoSCoW roadmap...', 'info', true);
    try {
      const res = await api('/api/roadmap/generate', { method: 'POST' });
      if (res && res.error) throw new Error(res.error);
      roadmapData = res;
      await loadRoadmapData();
      const featCount = roadmapData?.features?.length || 0;
      showToast(`✅ Roadmap generated (${featCount} features across ${roadmapData?.phases?.length || 3} phases)!`, 'success');
    } catch (err) {
      renderRoadmapBoard(roadmapData);
      showToast(`Roadmap generation failed: ${err.message}`, 'error');
    } finally {
      btnRunGenerate.disabled = false;
      btnRunGenerate.innerHTML = origHtml;
    }
  });

  btnExportMarkdown.addEventListener('click', async () => {
    const origHtml = btnExportMarkdown.innerHTML;
    btnExportMarkdown.disabled = true;
    btnExportMarkdown.textContent = '⏳ Exporting...';
    showToast('⏳ Exporting ROADMAP.md to project root...', 'info', true);
    try {
      const res = await api('/api/roadmap/export', { method: 'POST' });
      if (res && res.success) {
        showToast(`✅ Saved ROADMAP.md to: ${res.filePath}`, 'success');
      } else {
        showToast((res && res.error) || 'Failed to export ROADMAP.md', 'error');
      }
    } catch (err) {
      showToast(`Export failed: ${err.message}`, 'error');
    } finally {
      btnExportMarkdown.disabled = false;
      btnExportMarkdown.innerHTML = origHtml;
    }
  });

  const btnClearRoadmap = document.getElementById('btn-clear-roadmap');
  if (btnClearRoadmap) {
    btnClearRoadmap.addEventListener('click', async () => {
      const origHtml = btnClearRoadmap.innerHTML;
      btnClearRoadmap.disabled = true;
      btnClearRoadmap.textContent = '⏳ Deleting...';
      try {
        const res = await api('/api/roadmap/clear', { method: 'POST' });
        if (res && res.error) throw new Error(res.error);
        roadmapData = null;
        discoveryData = null;
        competitorData = null;
        renderDiscoveryCard(null);
        renderCompetitorCard(null);
        renderRoadmapBoard(null);
        showToast('🗑️ Deleted roadmap & discovery data for this project.', 'success');
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, 'error');
      } finally {
        btnClearRoadmap.disabled = false;
        btnClearRoadmap.innerHTML = origHtml;
      }
    });
  }

  // ==========================================================================
  // IDEATION & CODEBASE AUDITS LOGIC (APERANT MODEL)
  // ==========================================================================
  let ideationReport = null;
  let activeIdeationCategory = 'ALL';

  async function loadIdeationData() {
    try {
      const res = await api('/api/ideation');
      if (res && res.report) {
        ideationReport = res.report;
        renderHealthScores(ideationReport.healthScores);
        renderIdeationCards(ideationReport);
      } else {
        ideationReport = null;
        resetHealthScoresUI();
        renderIdeationCards(null);
      }
    } catch (e) {
      console.warn('Ideation load error:', e);
    }
  }

  function resetHealthScoresUI() {
    ['score-security', 'score-performance', 'score-quality', 'score-innovation'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.textContent = '--';
        el.classList.remove('score-good', 'score-warn', 'score-danger');
      }
    });
  }

  resetProjectScopedState = function () {
    roadmapData = null;
    discoveryData = null;
    competitorData = null;
    ideationReport = null;
    renderDiscoveryCard(null);
    renderCompetitorCard(null);
    renderRoadmapBoard(null);
    resetHealthScoresUI();
    renderIdeationCards(null);
  };

  async function runIdeationAudit(showNotification = true) {
    const btnRunIdeation = document.getElementById('btn-run-ideation');
    const origHtml = btnRunIdeation ? btnRunIdeation.innerHTML : '';
    if (btnRunIdeation) {
      btnRunIdeation.disabled = true;
      btnRunIdeation.textContent = '⏳ Auditing Codebase...';
    }
    const container = document.getElementById('ideation-cards-container');
    if (container) {
      const existingBanner = document.getElementById('ideation-loading-banner');
      if (existingBanner) existingBanner.remove();
      const banner = document.createElement('div');
      banner.id = 'ideation-loading-banner';
      banner.style.cssText = 'padding: 14px 16px; margin-bottom: 12px; border-radius: 8px; background: rgba(99, 102, 241, 0.14); border: 1px solid rgba(99, 102, 241, 0.4); color: var(--text-primary); font-weight: 500; display: flex; align-items: center; gap: 10px;';
      banner.innerHTML = '<span>⏳</span> <span>Running deep codebase ideation & 4-pillar audit...</span>';
      container.prepend(banner);
    }
    if (showNotification) showToast('⏳ Running deep codebase ideation scan...', 'info', true);
    try {
      const res = await api('/api/ideation/analyze', { method: 'POST' });
      if (res && res.error) throw new Error(res.error);
      if (res) {
        ideationReport = res;
        renderHealthScores(ideationReport.healthScores);
        renderIdeationCards(ideationReport);
        if (showNotification) showToast('✅ Ideation audit completed!', 'success');
      }
    } catch (err) {
      renderIdeationCards(ideationReport);
      if (showNotification) showToast(`Ideation audit failed: ${err.message}`, 'error');
    } finally {
      if (btnRunIdeation) {
        btnRunIdeation.disabled = false;
        btnRunIdeation.innerHTML = origHtml;
      }
    }
  }

  function renderHealthScores(scores) {
    if (!scores) return;

    const secEl = document.getElementById('score-security');
    const perfEl = document.getElementById('score-performance');
    const qEl = document.getElementById('score-quality');
    const innoEl = document.getElementById('score-innovation');

    function applyScoreClass(el, val) {
      el.textContent = `${val}/100`;
      el.classList.remove('score-good', 'score-warn', 'score-danger');
      if (val >= 80) el.classList.add('score-good');
      else if (val >= 60) el.classList.add('score-warn');
      else el.classList.add('score-danger');
    }

    applyScoreClass(secEl, scores.securityScore);
    applyScoreClass(perfEl, scores.performanceScore);
    applyScoreClass(qEl, scores.qualityScore);
    applyScoreClass(innoEl, scores.innovationIndex);
  }

  function renderIdeationCards(report) {
    const summaryText = document.getElementById('ideation-summary-text');
    const container = document.getElementById('ideation-cards-container');

    if (!report) {
      summaryText.textContent = 'No ideation scan data available.';
      container.innerHTML = `
        <div class="empty-state">
          <h3>No Ideation Findings</h3>
          <p>Click <b>"Run Ideation Audit"</b> above to inspect your codebase for improvements, performance, and security risks.</p>
        </div>
      `;
      return;
    }

    // Collect all items into a unified list
    const allItems = [
      ...report.codeImprovements.map(i => ({ ...i, pillar: 'code_improvements' })),
      ...report.performanceOptimizations.map(i => ({ ...i, pillar: 'performance_optimizations' })),
      ...report.securityVulnerabilities.map(i => ({ ...i, pillar: 'security_hardening' })),
      ...report.codeQualityIssues.map(i => ({ ...i, pillar: 'code_quality' }))
    ];

    const filtered = activeIdeationCategory === 'ALL'
      ? allItems
      : allItems.filter(i => i.pillar === activeIdeationCategory);

    summaryText.innerHTML = `
      <b>${allItems.length} Discoveries Mapped</b> (${report.codeImprovements.length} Features, ${report.performanceOptimizations.length} Perf, ${report.securityVulnerabilities.length} Security, ${report.codeQualityIssues.length} Quality) &bull; Files: <b>${report.metadata.filesScanned}</b>
    `;

    if (filtered.length === 0) {
      container.innerHTML = `<p class="text-muted" style="padding: 20px; text-align: center;">No items match this category filter.</p>`;
      return;
    }

    let html = '';

    for (const item of filtered) {
      let pillarBadge = '';
      let severityBadge = '';
      let detailsHtml = '';

      if (item.pillar === 'code_improvements') {
        pillarBadge = `<span class="badge badge-ci">🚀 Feature Discovery</span>`;
        severityBadge = `<span class="badge" style="font-size:0.7rem;">Effort: ${item.estimated_effort.toUpperCase()}</span>`;
        detailsHtml = `
          <div class="ideation-detail-item">
            <span class="detail-lbl">Builds Upon</span>
            <span class="detail-val">${escapeHtml(item.builds_upon.join(', '))}</span>
          </div>
          <div class="ideation-detail-item">
            <span class="detail-lbl">Affected Files</span>
            <span class="detail-val" style="font-family: var(--font-mono); font-size: 0.76rem;">${escapeHtml(item.affected_files.join(', '))}</span>
          </div>
          <div class="ideation-detail-item" style="grid-column: 1 / -1;">
            <span class="detail-lbl">Implementation Approach</span>
            <span class="detail-val">${escapeHtml(item.implementation_approach)}</span>
          </div>
        `;
      } else if (item.pillar === 'performance_optimizations') {
        pillarBadge = `<span class="badge badge-perf">⚡ Performance</span>`;
        severityBadge = `<span class="badge badge-${item.impact === 'high' ? 'critical' : 'medium'}">Impact: ${item.impact.toUpperCase()}</span>`;
        detailsHtml = `
          <div class="ideation-detail-item">
            <span class="detail-lbl">Current Metric</span>
            <span class="detail-val">${escapeHtml(item.currentMetric)}</span>
          </div>
          <div class="ideation-detail-item">
            <span class="detail-lbl">Expected Improvement</span>
            <span class="detail-val" style="color: #34d399;">${escapeHtml(item.expectedImprovement)}</span>
          </div>
          <div class="ideation-detail-item" style="grid-column: 1 / -1;">
            <span class="detail-lbl">Implementation Steps</span>
            <span class="detail-val">${escapeHtml(item.implementation)}</span>
          </div>
        `;
      } else if (item.pillar === 'security_hardening') {
        pillarBadge = `<span class="badge badge-sec">🛡️ Security Risk</span>`;
        severityBadge = `<span class="badge badge-${item.severity}">${item.severity.toUpperCase()} SEVERITY</span>`;
        detailsHtml = `
          <div class="ideation-detail-item">
            <span class="detail-lbl">Vulnerability</span>
            <span class="detail-val"><b>${escapeHtml(item.vulnerability)}</b></span>
          </div>
          <div class="ideation-detail-item">
            <span class="detail-lbl">Compliance</span>
            <span class="detail-val">${escapeHtml(item.compliance.join(', '))}</span>
          </div>
          <div class="ideation-detail-item" style="grid-column: 1 / -1;">
            <span class="detail-lbl">Remediation Guidance</span>
            <span class="detail-val">${escapeHtml(item.remediation)}</span>
          </div>
        `;
      } else if (item.pillar === 'code_quality') {
        pillarBadge = `<span class="badge badge-cq">🧹 Code Quality</span>`;
        severityBadge = `<span class="badge" style="font-size:0.7rem;">Effort: ${item.estimatedEffort.toUpperCase()}</span>`;
        detailsHtml = `
          <div class="ideation-detail-item">
            <span class="detail-lbl">Best Practice</span>
            <span class="detail-val">${escapeHtml(item.bestPractice)}</span>
          </div>
          <div class="ideation-detail-item">
            <span class="detail-lbl">Affected Files</span>
            <span class="detail-val" style="font-family: var(--font-mono); font-size: 0.76rem;">${escapeHtml(item.affectedFiles.join(', '))}</span>
          </div>
          <div class="ideation-detail-item" style="grid-column: 1 / -1;">
            <span class="detail-lbl">Proposed Refactoring</span>
            <span class="detail-val">${escapeHtml(item.proposedChange)}</span>
          </div>
        `;
      }

      const isPromoted = item.status === 'promoted_to_roadmap';

      html += `
        <div class="ideation-card" id="ideation-card-${item.id}">
          <div class="ideation-top-row">
            <div class="ideation-badges">
              <span class="chip" style="font-weight: 700;">${item.id.toUpperCase()}</span>
              ${pillarBadge}
              ${severityBadge}
            </div>
            <div class="ideation-status-badge">
              Status: <b>${item.status}</b>
            </div>
          </div>
          <div class="ideation-title">${escapeHtml(item.title)}</div>
          <div class="ideation-desc">${escapeHtml(item.description)}</div>
          <div class="ideation-details-grid">
            ${detailsHtml}
          </div>
          <div class="ideation-footer">
            <span style="font-size: 0.78rem; color: var(--text-muted); font-style: italic;">
              ${escapeHtml(item.rationale.slice(0, 110))}...
            </span>
            <div class="ideation-actions">
              <button class="btn-promote ${isPromoted ? 'promoted' : ''}" data-idea-id="${item.id}" ${isPromoted ? 'disabled' : ''}>
                ${isPromoted ? '✔ On Roadmap' : '➕ Promote to Roadmap'}
              </button>
              <button class="btn-feature-prompt btn-copy-idea-prompt" data-idea-id="${item.id}" title="Copy AI prompt to implement/fix this finding">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                Copy Prompt
              </button>
              <button class="btn-feature-delete btn-delete-idea" data-delete-idea-id="${item.id}" title="Delete this finding from report">
                🗑️ Delete
              </button>
            </div>
          </div>
        </div>
      `;
    }

    container.innerHTML = html;

    // Attach Promote to Roadmap Listeners
    container.querySelectorAll('.btn-promote:not(.promoted)').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ideaId = btn.getAttribute('data-idea-id');
        try {
          showToast(`Promoting [${ideaId}] to Roadmap...`);
          const res = await api('/api/ideation/promote', {
            method: 'POST',
            body: JSON.stringify({ ideaId })
          });
          if (res.success) {
            showToast(res.message, 'success');
            btn.classList.add('promoted');
            btn.textContent = '✔ On Roadmap';
            btn.disabled = true;
          }
        } catch (err) {
          showToast(`Promotion failed: ${err.message}`, 'error');
        }
      });
    });

    // Attach Copy Prompt Listeners
    container.querySelectorAll('.btn-copy-idea-prompt').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ideaId = btn.getAttribute('data-idea-id');
        const item = allItems.find(i => i.id === ideaId);
        if (!item) return;

        const promptText = generatePromptForIdeationItem(item, report);
        const ok = await copyTextToClipboard(promptText);
        if (ok) {
          flashButtonCopied(btn, '✅ Copied!');
          showToast(`📋 Copied implementation prompt for [${item.id}] ${item.title}!`, 'success');
        } else {
          showToast('Failed to copy to clipboard', 'error');
        }
      });
    });

    // Attach Delete Idea Listeners
    container.querySelectorAll('.btn-delete-idea').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ideaId = btn.getAttribute('data-delete-idea-id');
        if (!ideaId) return;
        btn.disabled = true;
        try {
          const updatedReport = await api('/api/ideation/delete', {
            method: 'POST',
            body: JSON.stringify({ ideaId })
          });
          if (updatedReport && !updatedReport.error) {
            ideationReport = updatedReport;
            renderHealthScores(ideationReport.healthScores);
            renderIdeationCards(ideationReport);
            showToast(`🗑️ Deleted finding [${ideaId.toUpperCase()}] from ideation report.`, 'success');
          } else {
            throw new Error(updatedReport?.error || 'Failed to delete finding');
          }
        } catch (err) {
          btn.disabled = false;
          showToast(`Failed to delete finding: ${err.message}`, 'error');
        }
      });
    });
  }

  function generatePromptForIdeationItem(item, report) {
    return `### Antigravity Task: Address Ideation Finding [${item.id.toUpperCase()}] ${item.title}

**Context:**
Project: ${report.projectName}
Type: ${item.type}
Rationale: ${item.rationale}

**Description:**
${item.description}

**Details:**
${item.affected_files ? `Affected Files: ${item.affected_files.join(', ')}` : ''}
${item.affectedFiles ? `Affected Files: ${item.affectedFiles.join(', ')}` : ''}
${item.remediation ? `Remediation Guidance: ${item.remediation}` : ''}
${item.implementation ? `Implementation: ${item.implementation}` : ''}
${item.implementation_approach ? `Approach: ${item.implementation_approach}` : ''}

**Instructions:**
Inspect the referenced files, implement the recommended solution adhering to project patterns, write unit tests to verify the fix/feature, and ensure zero regressions.`;
  }

  // Ideation Category Pills
  document.querySelectorAll('#ideation-category-pills button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#ideation-category-pills button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeIdeationCategory = btn.getAttribute('data-ideation-cat');
      renderIdeationCards(ideationReport);
    });
  });

  // Action Buttons
  document.getElementById('btn-run-ideation').addEventListener('click', () => runIdeationAudit(true));

  const btnExportIdeation = document.getElementById('btn-export-ideation');
  btnExportIdeation.addEventListener('click', async () => {
    const origHtml = btnExportIdeation.innerHTML;
    btnExportIdeation.disabled = true;
    btnExportIdeation.textContent = '⏳ Exporting...';
    showToast('⏳ Exporting IDEATION.md to project root...', 'info', true);
    try {
      const res = await api('/api/ideation/export', { method: 'POST' });
      if (res && res.success) {
        showToast(`✅ Saved IDEATION.md to: ${res.filePath}`, 'success');
      } else {
        showToast((res && res.error) || 'Failed to export IDEATION.md', 'error');
      }
    } catch (err) {
      showToast(`Export failed: ${err.message}`, 'error');
    } finally {
      btnExportIdeation.disabled = false;
      btnExportIdeation.innerHTML = origHtml;
    }
  });

  const btnClearIdeation = document.getElementById('btn-clear-ideation');
  if (btnClearIdeation) {
    btnClearIdeation.addEventListener('click', async () => {
      const origHtml = btnClearIdeation.innerHTML;
      btnClearIdeation.disabled = true;
      btnClearIdeation.textContent = '⏳ Deleting...';
      try {
        const res = await api('/api/ideation/clear', { method: 'POST' });
        if (res && res.error) throw new Error(res.error);
        ideationReport = null;
        resetHealthScoresUI();
        renderIdeationCards(null);
        showToast('🗑️ Deleted ideation audit report for this project.', 'success');
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, 'error');
      } finally {
        btnClearIdeation.disabled = false;
        btnClearIdeation.innerHTML = origHtml;
      }
    });
  }

  // ==========================================================================
  // AGENCY AGENTS INTEGRATION LOGIC
  // ==========================================================================
  let agencyData = null;
  let agencyAgents = [];
  let agencySearchQuery = '';

  const agencyCountVal = document.getElementById('agency-count-val');
  const agencyStatusVal = document.getElementById('agency-status-val');
  const agencyStatusDesc = document.getElementById('agency-status-desc');
  const agencyAgentsCounter = document.getElementById('agency-agents-counter');
  const agencyDirectoryGrid = document.getElementById('agency-directory-grid');
  const agencySearchInput = document.getElementById('agency-search-input');
  const btnIntegrateAgency = document.getElementById('btn-integrate-agency');
  const btnRefreshAgency = document.getElementById('btn-refresh-agency');

  const fileCheckRegistry = document.getElementById('file-check-registry');
  const fileCheckPipeline = document.getElementById('file-check-pipeline');
  const fileCheckRule = document.getElementById('file-check-rule');
  const fileCheckReadme = document.getElementById('file-check-readme');

  async function loadAgencyData() {
    try {
      const statusRes = await api('/api/agency/status');
      if (statusRes) {
        agencyData = statusRes.status || statusRes;
        renderAgencyStatus(agencyData);
      }

      const agentsRes = await api('/api/agency/agents');
      if (agentsRes && agentsRes.agents) {
        agencyAgents = agentsRes.agents;
        renderAgencyDirectory();
      }
    } catch (err) {
      console.warn('Error loading agency data:', err);
    }
  }

  function renderAgencyStatus(status) {
    if (!status) return;

    const count = status.installedAgentsCount ?? status.agentCount ?? (agencyAgents ? agencyAgents.length : 0);
    const isIntegrated = status.integrated ?? status.isIntegrated ?? false;
    const files = status.filesPresent || {};
    const hasReg = status.hasRegistry ?? files.registry ?? false;
    const hasPipe = status.hasPipelineWorkflow ?? files.pipeline ?? false;
    const hasRule = status.hasCallingRule ?? files.rule ?? false;
    const hasRead = status.hasGuide ?? files.readme ?? false;

    if (agencyCountVal) {
      agencyCountVal.textContent = count;
    }

    if (agencyStatusVal) {
      if (isIntegrated) {
        agencyStatusVal.textContent = 'Integrated';
        agencyStatusVal.className = 'health-score-val score-good';
      } else {
        agencyStatusVal.textContent = 'Pending';
        agencyStatusVal.className = 'health-score-val text-warning';
      }
    }

    if (agencyStatusDesc) {
      agencyStatusDesc.textContent = isIntegrated
        ? 'Ready for multi-agent workflows'
        : 'Click Integrate to bootstrap';
    }

    // Update file pills
    updateFilePill(fileCheckRegistry, hasReg, 'docs/agency-registry.md');
    updateFilePill(fileCheckPipeline, hasPipe, '.agents/workflows/agency-pipeline.md');
    updateFilePill(fileCheckRule, hasRule, '.agents/rules/inter-agent-calling.md');
    updateFilePill(fileCheckReadme, hasRead, 'agency-readme.md');
  }

  function updateFilePill(el, exists, label) {
    if (!el) return;
    el.className = `agency-file-pill ${exists ? 'present' : 'missing'}`;
    el.innerHTML = `<span>${exists ? '✅' : '⚪'}</span> ${label}`;
  }

  function renderAgencyDirectory() {
    if (!agencyDirectoryGrid) return;

    const q = (agencySearchQuery || '').trim().toLowerCase();
    const filtered = agencyAgents.filter(a => {
      if (!q) return true;
      const slug = a.slug || a.id || a.name || '';
      const desc = a.description || '';
      return slug.toLowerCase().includes(q) || desc.toLowerCase().includes(q);
    });

    if (agencyAgentsCounter) {
      agencyAgentsCounter.textContent = `Showing ${filtered.length} of ${agencyAgents.length} agents`;
    }

    if (filtered.length === 0) {
      agencyDirectoryGrid.innerHTML = `
        <div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--text-muted);">
          <p style="font-size: 1.1rem; margin-bottom: 8px;">No matching agency specialists found</p>
          <small>Try a different keyword or click "Re-Scan Agents" if you recently installed more in the Agency App.</small>
        </div>
      `;
      return;
    }

    agencyDirectoryGrid.innerHTML = filtered.map(a => {
      const displayId = a.slug || a.id || a.name;
      const cleanDesc = escapeHtml(a.description || 'Specialized AI workflow agent');
      return `
        <div class="agency-agent-card">
          <div class="agency-agent-top">
            <span class="agency-agent-name">${escapeHtml(displayId)}</span>
            <span class="badge badge-accent">Agent</span>
          </div>
          <p class="agency-agent-desc" title="${cleanDesc}">${cleanDesc}</p>
          <div class="agency-agent-footer">
            <button class="agency-btn-copy-name" data-copy-name="${escapeHtml(displayId)}" title="Copy agent identifier">
              📋 Copy ID
            </button>
            <button class="agency-btn-use-agent" data-call-agent="${escapeHtml(displayId)}" title="Copy handoff delegation block">
              ✨ Call Agent
            </button>
          </div>
        </div>
      `;
    }).join('');

    // Attach listener for Copy ID
    agencyDirectoryGrid.querySelectorAll('.agency-btn-copy-name').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-copy-name');
        const ok = await copyTextToClipboard(id);
        if (ok) {
          flashButtonCopied(btn, '✅ Copied!');
          showToast(`📋 Copied agent name: ${id}`, 'success');
        } else {
          showToast('Failed to copy', 'error');
        }
      });
    });

    // Attach listener for Call Agent
    agencyDirectoryGrid.querySelectorAll('.agency-btn-use-agent').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-call-agent');
        const delegationSnippet = `[CALL_AGENT: ${id}]\nContext: <Brief explanation of what has been accomplished so far>\nTask: <Clear, actionable instructions for this specialist>\nConstraints: <Any requirements, tech constraints, or guidelines>`;
        const ok = await copyTextToClipboard(delegationSnippet);
        if (ok) {
          flashButtonCopied(btn, '✅ Copied!');
          showToast(`✨ Copied [CALL_AGENT: ${id}] delegation snippet!`, 'success');
        } else {
          showToast('Failed to copy snippet', 'error');
        }
      });
    });
  }

  async function runAgencyIntegration() {
    if (btnIntegrateAgency) {
      btnIntegrateAgency.disabled = true;
      btnIntegrateAgency.textContent = '⏳ Integrating...';
    }
    showToast('⚡ Integrating Agency Agents...', 'info');

    try {
      const res = await api('/api/agency/integrate', {
        method: 'POST',
        body: JSON.stringify({ workspacePath: currentWorkspace })
      });
      if (res && res.success) {
        const count = res.agentsDetected ?? res.detectedAgents ?? res.result?.detectedAgents ?? 0;
        showToast(`✅ Integrated ${count} Agency Agents! Generated registry & pipeline.`, 'success');
        await loadAgencyData();
        await loadData(); // Reload prompts so new Agency prompts show in Prompt Library
      } else {
        showToast((res && res.error) || 'Integration failed', 'error');
      }
    } catch (err) {
      showToast(`Integration error: ${err.message}`, 'error');
    } finally {
      if (btnIntegrateAgency) {
        btnIntegrateAgency.disabled = false;
        btnIntegrateAgency.textContent = '⚡ Integrate Agency Agents';
      }
    }
  }

  // Search input
  if (agencySearchInput) {
    agencySearchInput.addEventListener('input', (e) => {
      agencySearchQuery = e.target.value;
      renderAgencyDirectory();
    });
  }

  // Integrate & Refresh Buttons
  if (btnIntegrateAgency) {
    btnIntegrateAgency.addEventListener('click', runAgencyIntegration);
  }
  if (btnRefreshAgency) {
    btnRefreshAgency.addEventListener('click', async () => {
      showToast('🔄 Re-scanning installed Agency agents...', 'info');
      await loadAgencyData();
      showToast('Scanned agency directory.');
    });
  }

  // 1-Click Agency Quick Prompts
  document.querySelectorAll('.btn-agency-quick-prompt').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-template-key');
      const promptIdMap = {
        'new-project': 'agency-orchestrator-new-project',
        'new-feature': 'agency-feature-pipeline',
        'deep-research': 'agency-deep-research',
        'reality-check': 'agency-reality-check'
      };
      const targetId = promptIdMap[key];
      const found = prompts.find(p => p.id === targetId);

      if (found) {
        openPasteModal(found);
      } else {
        // Switch to Prompts tab or run integration
        showToast('Please click "⚡ Integrate Agency Agents" first to load these prompts into your library.', 'info');
      }
    });
  });

  // ==========================================================================
  // MULTIPLAYER CODING (HOST CONSOLE) LOGIC & LIVE WEBSOCKET
  // ==========================================================================
  const btnMpToggleRoom = document.getElementById('btn-mp-toggle-room');
  const mpStatusPill = document.getElementById('mp-status-pill');
  const mpAgentBadge = document.getElementById('mp-agent-badge');
  const mpDiffBadge = document.getElementById('mp-diff-badge');
  const mpWsPath = document.getElementById('mp-ws-path');
  const mpSetupCard = document.getElementById('mp-setup-card');
  const mpActivePanel = document.getElementById('mp-active-panel');
  const mpHostNameInput = document.getElementById('mp-host-name');
  const mpPasscodeInput = document.getElementById('mp-passcode-input');
  const mpInitApproval = document.getElementById('mp-init-approval');

  const mpPortLabel = document.getElementById('mp-port-label');
  const btnMpCopyEdit = document.getElementById('btn-mp-copy-edit');
  const btnMpCopyView = document.getElementById('btn-mp-copy-view');
  const btnMpRotate = document.getElementById('btn-mp-rotate');
  const mpLanPreview = document.getElementById('mp-lan-preview');
  const btnMpTunnelStart = document.getElementById('btn-mp-tunnel-start');
  const btnMpTunnelStop = document.getElementById('btn-mp-tunnel-stop');
  const mpCustomTunnelInput = document.getElementById('mp-custom-tunnel-input');
  const btnMpTunnelCustom = document.getElementById('btn-mp-tunnel-custom');
  const mpTunnelStatus = document.getElementById('mp-tunnel-status');

  const mpParticipantsCount = document.getElementById('mp-participants-count');
  const mpToggleApproval = document.getElementById('mp-toggle-approval');
  const mpToggleViewerChat = document.getElementById('mp-toggle-viewer-chat');
  const mpParticipantsList = document.getElementById('mp-participants-list');

  const mpPendingSection = document.getElementById('mp-pending-section');
  const mpPendingCount = document.getElementById('mp-pending-count');
  const mpPendingList = document.getElementById('mp-pending-list');

  const mpWsState = document.getElementById('mp-ws-state');
  const mpMessagesFeed = document.getElementById('mp-messages-feed');
  const mpModeChat = document.getElementById('mp-mode-chat');
  const mpModePrompt = document.getElementById('mp-mode-prompt');
  const mpComposerInput = document.getElementById('mp-composer-input');
  const btnMpSend = document.getElementById('btn-mp-send');

  let mpHostState = null;
  let mpHostWs = null;
  let mpHostWsToken = '';
  let mpComposerMode = 'chat';

  function closeHostMpSocket() {
    if (mpHostWs) {
      try {
        mpHostWs.onclose = null;
        mpHostWs.onerror = null;
        mpHostWs.onmessage = null;
        mpHostWs.close();
      } catch {}
      mpHostWs = null;
      mpHostWsToken = '';
    }
  }

  function connectHostMpSocket(guestWsUrl, token) {
    if (!guestWsUrl || !token) return;
    if (mpHostWs && mpHostWsToken === token && mpHostWs.readyState <= 1) return;
    closeHostMpSocket();

    mpHostWsToken = token;
    if (mpWsState) mpWsState.textContent = 'Connecting...';
    try {
      const ws = new WebSocket(guestWsUrl);
      mpHostWs = ws;

      ws.onopen = () => {
        if (mpWsState) mpWsState.textContent = 'Live WS';
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          applyHostWsEvent(msg);
        } catch {}
      };

      ws.onclose = () => {
        if (mpWsState) mpWsState.textContent = 'Disconnected';
        mpHostWs = null;
      };
    } catch {
      if (mpWsState) mpWsState.textContent = 'Poll fallback';
    }
  }

  function applyHostWsEvent(ev) {
    if (!mpHostState || !mpHostState.snapshot || !ev || !ev.type) return;
    const snap = mpHostState.snapshot;
    const p = ev.payload || {};

    switch (ev.type) {
      case 'room:snapshot':
        mpHostState.snapshot = p;
        renderMultiplayerView();
        break;
      case 'presence:update':
        snap.participants = p.participants || [];
        renderMpParticipants();
        break;
      case 'message:new':
      case 'agent:output':
        if (p.message) {
          if (!snap.messages.some(m => m.id === p.message.id)) {
            snap.messages.push(p.message);
          }
          renderMpMessages();
        }
        break;
      case 'prompt:queued':
        if (p.pending) {
          if (!snap.pendingPrompts.some(x => x.id === p.pending.id)) {
            snap.pendingPrompts.push(p.pending);
          }
          renderMpPendingPrompts();
        }
        break;
      case 'prompt:resolved':
        if (p.promptId) {
          snap.pendingPrompts = snap.pendingPrompts.filter(x => x.id !== p.promptId);
          renderMpPendingPrompts();
        }
        break;
      case 'agent:status':
        snap.agentStatus = p.status || 'idle';
        snap.agentMode = p.mode || snap.agentMode;
        renderMpHeaderBadges();
        break;
      case 'workspace:diff_updated':
        snap.diffSummary = p;
        renderMpHeaderBadges();
        break;
      case 'role:changed':
        if (p.participantId && p.role) {
          snap.participants = snap.participants.map(u =>
            u.id === p.participantId ? { ...u, role: p.role } : u
          );
          renderMpParticipants();
        }
        break;
      case 'room:closed':
        closeHostMpSocket();
        loadMultiplayerStatus();
        break;
    }
  }

  async function loadMultiplayerStatus() {
    try {
      const res = await api('/api/multiplayer/status');
      if (res) {
        mpHostState = res;
        renderMultiplayerView();
        if (res.active && res.guestWsUrl && res.hostSessionToken) {
          connectHostMpSocket(res.guestWsUrl, res.hostSessionToken);
        } else {
          closeHostMpSocket();
        }
      }
    } catch {}
  }

  function renderMpHeaderBadges() {
    if (!mpHostState) return;
    const active = Boolean(mpHostState.active);
    const snap = mpHostState.snapshot || {};

    if (mpStatusPill) {
      mpStatusPill.textContent = active ? '● Live' : 'Inactive';
      mpStatusPill.className = `mp-pill ${active ? 'mp-pill-live' : 'mp-pill-off'}`;
    }
    if (mpAgentBadge) {
      const mode = snap.agentMode || 'mcp';
      const status = snap.agentStatus === 'thinking' ? ' (thinking...)' : '';
      mpAgentBadge.textContent = active ? `AI: ${mode}${status}` : 'Mode: --';
    }
    if (mpDiffBadge) {
      const count = snap.diffSummary?.files?.length ?? 0;
      mpDiffBadge.textContent = `${count} diff${count === 1 ? '' : 's'}`;
    }
    if (mpWsPath) {
      mpWsPath.textContent = snap.workspacePath || currentWorkspace || '--';
    }
    if (btnMpToggleRoom) {
      btnMpToggleRoom.textContent = active ? '⏹ Stop Room' : '▶ Start Multiplayer Room';
      btnMpToggleRoom.className = active ? 'btn btn-secondary btn-generate-main' : 'btn btn-primary btn-generate-main';
    }
  }

  function renderMpParticipants() {
    if (!mpParticipantsList || !mpHostState?.snapshot) return;
    const participants = mpHostState.snapshot.participants || [];
    const onlineCount = participants.filter(p => p.connected).length;
    if (mpParticipantsCount) {
      mpParticipantsCount.textContent = `${onlineCount}/${participants.length} online`;
    }

    mpParticipantsList.innerHTML = participants.map(p => {
      const dotClass = p.connected ? 'mp-dot-online' : 'mp-dot-offline';
      const roleTag = p.role === 'host' ? 'Host' : p.role === 'editor' ? 'Can edit' : 'Can view';
      const nextRole = p.role === 'editor' ? 'viewer' : 'editor';
      const toggleLabel = p.role === 'editor' ? 'Set View' : 'Set Edit';
      const controls = p.role === 'host'
        ? '<span class="mp-pill">Host</span>'
        : `
          <button class="btn btn-xs btn-secondary btn-mp-role" data-pid="${escapeHtml(p.id)}" data-role="${nextRole}">${toggleLabel}</button>
          <button class="btn btn-xs btn-secondary btn-mp-kick" data-pid="${escapeHtml(p.id)}" title="Remove participant">Kick</button>
        `;
      return `
        <div class="mp-participant-row">
          <div class="mp-participant-info">
            <span class="${dotClass}"></span>
            <strong>${escapeHtml(p.displayName)}</strong>
            <span class="mp-pill">${escapeHtml(roleTag)}</span>
            ${p.typing ? '<span class="mp-muted-mono">typing...</span>' : ''}
          </div>
          <div class="mp-participant-actions">${controls}</div>
        </div>
      `;
    }).join('');

    mpParticipantsList.querySelectorAll('.btn-mp-role').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pid = btn.getAttribute('data-pid');
        const role = btn.getAttribute('data-role');
        await api(`/api/multiplayer/participants/${encodeURIComponent(pid)}/role`, {
          method: 'POST',
          body: JSON.stringify({ role })
        });
      });
    });

    mpParticipantsList.querySelectorAll('.btn-mp-kick').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pid = btn.getAttribute('data-pid');
        await api(`/api/multiplayer/participants/${encodeURIComponent(pid)}/kick`, {
          method: 'POST',
          body: JSON.stringify({})
        });
      });
    });
  }

  function renderMpPendingPrompts() {
    if (!mpPendingSection || !mpPendingList || !mpHostState?.snapshot) return;
    const pending = mpHostState.snapshot.pendingPrompts || [];
    mpPendingSection.classList.toggle('hidden', pending.length === 0);
    if (mpPendingCount) mpPendingCount.textContent = String(pending.length);

    mpPendingList.innerHTML = pending.map(item => `
      <div class="mp-pending-item">
        <div class="mp-pending-meta">🤖 Prompt from <strong>${escapeHtml(item.authorName)}</strong></div>
        <div class="mp-pending-text">${escapeHtml(item.prompt)}</div>
        <div class="mp-btn-row" style="margin-bottom:0;">
          <button class="btn btn-xs btn-primary btn-mp-approve" data-id="${escapeHtml(item.id)}">✅ Approve &amp; Send</button>
          <button class="btn btn-xs btn-secondary btn-mp-reject" data-id="${escapeHtml(item.id)}">❌ Reject</button>
        </div>
      </div>
    `).join('');

    mpPendingList.querySelectorAll('.btn-mp-approve').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        await api(`/api/multiplayer/prompts/${encodeURIComponent(id)}/approve`, {
          method: 'POST',
          body: JSON.stringify({})
        });
      });
    });

    mpPendingList.querySelectorAll('.btn-mp-reject').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-id');
        await api(`/api/multiplayer/prompts/${encodeURIComponent(id)}/reject`, {
          method: 'POST',
          body: JSON.stringify({})
        });
      });
    });
  }

  function formatMpInlineMarkdown(rawText) {
    const str = String(rawText || '');
    const codeTokens = [];
    const withCodeTokens = str.replace(/`([^`\n]+)`/g, (_m, inner) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="msg-inline-code">${escapeHtml(inner)}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    const linkTokens = [];
    const withLinkTokens = withCodeTokens.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
      const idx = linkTokens.length;
      const cleanHref = String(href || '').trim();
      if (/^https?:\/\//i.test(cleanHref)) {
        linkTokens.push(
          `<a class="msg-link" href="${escapeHtml(cleanHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
        );
      } else {
        linkTokens.push(`<code class="msg-file-ref" title="${escapeHtml(cleanHref)}">${escapeHtml(label)}</code>`);
      }
      return `\u0000LINK${idx}\u0000`;
    });

    let html = escapeHtml(withLinkTokens);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1<em>$2</em>');
    html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    html = html.replace(/\u0000LINK(\d+)\u0000/g, (_m, idx) => linkTokens[Number(idx)] || '');
    html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
    return html;
  }

  function renderMpMarkdownSegment(segment) {
    const lines = String(segment || '').replace(/\r\n/g, '\n').split('\n');
    let out = '';
    let i = 0;

    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) { i += 1; continue; }
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out += '<hr class="msg-hr">';
        i += 1;
        continue;
      }
      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const tag = `h${Math.min(level + 2, 6)}`;
        out += `<${tag} class="msg-heading msg-h${level}">${formatMpInlineMarkdown(headingMatch[2])}</${tag}>`;
        i += 1;
        continue;
      }
      if (/^>\s?/.test(trimmed)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          quoteLines.push(formatMpInlineMarkdown(lines[i].trim().replace(/^>\s?/, '')));
          i += 1;
        }
        out += `<blockquote class="msg-quote">${quoteLines.join('<br>')}</blockquote>`;
        continue;
      }
      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatMpInlineMarkdown(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`);
          i += 1;
        }
        out += `<ul class="msg-list">${items.join('')}</ul>`;
        continue;
      }
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatMpInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
          i += 1;
        }
        out += `<ol class="msg-list msg-list-ordered">${items.join('')}</ol>`;
        continue;
      }
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (!cur || /^(?:-{3,}|\*{3,}|_{3,})$/.test(cur) || /^(#{1,4})\s+/.test(cur) || /^>\s?/.test(cur) || /^[-*]\s+/.test(cur) || /^\d+\.\s+/.test(cur)) {
          break;
        }
        paraLines.push(formatMpInlineMarkdown(lines[i]));
        i += 1;
      }
      if (paraLines.length > 0) {
        out += `<p class="msg-para">${paraLines.join('<br>')}</p>`;
      }
    }
    return out;
  }

  function renderMpMessageBody(content) {
    const raw = String(content || '');
    if (!raw) return '';
    const parts = raw.split(/```/);
    let out = '';
    for (let i = 0; i < parts.length; i += 1) {
      if (i % 2 === 1) {
        let code = parts[i];
        const firstNewline = code.indexOf('\n');
        if (firstNewline !== -1 && /^[a-zA-Z0-9_+-]{1,20}$/.test(code.slice(0, firstNewline).trim())) {
          code = code.slice(firstNewline + 1);
        }
        out += `<pre class="msg-code-block"><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`;
      } else if (parts[i]) {
        const segmentHtml = renderMpMarkdownSegment(parts[i]);
        if (segmentHtml) out += `<div class="msg-text-segment">${segmentHtml}</div>`;
      }
    }
    return out;
  }

  function renderMpMessages() {
    if (!mpMessagesFeed || !mpHostState?.snapshot) return;
    const msgs = mpHostState.snapshot.messages || [];
    if (msgs.length === 0) {
      mpMessagesFeed.innerHTML = '<div class="mp-muted-mono">No messages yet. Share an invite link to start collaborating.</div>';
      return;
    }

    mpMessagesFeed.innerHTML = msgs.map(m => {
      const time = m.createdAt ? new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const kindClass = `mp-msg-${m.kind || 'chat'}`;
      const attHtml = Array.isArray(m.attachments) && m.attachments.length > 0
        ? `<div class="mp-muted-mono" style="margin-top:4px;">📎 ${m.attachments.map(a => escapeHtml(`${a.source}: ${a.title}`)).join(' • ')}</div>`
        : '';
      const bodyHtml = m.kind === 'system' ? escapeHtml(m.content) : renderMpMessageBody(m.content);
      return `
        <div class="mp-msg ${kindClass}">
          <div class="mp-msg-header">
            <span><strong>${escapeHtml(m.authorName)}</strong> (${escapeHtml(m.kind)})</span>
            <span>${escapeHtml(time)}</span>
          </div>
          <div class="mp-msg-body">${bodyHtml}${attHtml}</div>
        </div>
      `;
    }).join('');
    mpMessagesFeed.scrollTop = mpMessagesFeed.scrollHeight;
  }

  function renderMultiplayerView() {
    if (!mpHostState) return;
    renderMpHeaderBadges();

    const active = Boolean(mpHostState.active);
    if (mpSetupCard) mpSetupCard.classList.toggle('hidden', active);
    if (mpActivePanel) mpActivePanel.classList.toggle('hidden', !active);

    if (!active) return;

    const snap = mpHostState.snapshot || {};
    const tunnel = snap.tunnel || {};

    if (mpPortLabel) {
      mpPortLabel.textContent = `Guest Port: ${mpHostState.guestPort ?? '--'}`;
    }
    if (mpLanPreview) {
      const lanLink = mpHostState.lanEditUrl || mpHostState.editInviteUrl || '--';
      mpLanPreview.textContent = `LAN Edit Link: ${lanLink}`;
    }
    if (mpToggleApproval) {
      mpToggleApproval.checked = snap.settings?.requireHostApproval !== false;
    }
    if (mpToggleViewerChat) {
      mpToggleViewerChat.checked = Boolean(snap.settings?.allowViewerChat);
    }

    const tunnelActive = tunnel.status === 'active' && Boolean(tunnel.publicUrl);
    if (btnMpTunnelStart) btnMpTunnelStart.classList.toggle('hidden', tunnelActive);
    if (btnMpTunnelStop) btnMpTunnelStop.classList.toggle('hidden', !tunnelActive);
    if (mpTunnelStatus) {
      if (tunnelActive) {
        mpTunnelStatus.textContent = `Public Tunnel (${tunnel.mode}): ${tunnel.publicUrl}`;
      } else if (tunnel.status === 'error') {
        mpTunnelStatus.textContent = `Tunnel error: ${tunnel.error || 'Failed to start tunnel'}`;
      } else {
        mpTunnelStatus.textContent = 'Tunnel: Stopped (LAN/localhost ready)';
      }
    }

    renderMpParticipants();
    renderMpPendingPrompts();
    renderMpMessages();
  }

  if (btnMpToggleRoom) {
    btnMpToggleRoom.addEventListener('click', async () => {
      if (mpHostState && mpHostState.active) {
        await api('/api/multiplayer/stop', { method: 'POST', body: JSON.stringify({}) });
        closeHostMpSocket();
        showToast('Multiplayer room stopped.', 'info');
        await loadMultiplayerStatus();
      } else {
        btnMpToggleRoom.disabled = true;
        try {
          const convId = window.sidecar && window.sidecar.conversationId ? window.sidecar.conversationId : undefined;
          const res = await api('/api/multiplayer/start', {
            method: 'POST',
            body: JSON.stringify({
              workspacePath: currentWorkspace,
              conversationId: convId,
              hostName: mpHostNameInput ? mpHostNameInput.value.trim() || 'Host' : 'Host',
              passcode: mpPasscodeInput ? mpPasscodeInput.value : undefined,
              requireHostApproval: mpInitApproval ? mpInitApproval.checked : true
            })
          });
          if (res && res.active) {
            showToast(`👥 Room live on port ${res.guestPort}!`, 'success');
            await loadMultiplayerStatus();
          } else {
            showToast((res && res.error) || 'Failed to start room', 'error');
          }
        } finally {
          btnMpToggleRoom.disabled = false;
        }
      }
    });
  }

  if (btnMpCopyEdit) {
    btnMpCopyEdit.addEventListener('click', async () => {
      if (!mpHostState) return;
      const url = mpHostState.publicEditUrl || mpHostState.lanEditUrl || mpHostState.editInviteUrl;
      if (!url) return showToast('No active edit invite URL', 'error');
      const ok = await copyTextToClipboard(url);
      showToast(ok ? '📋 Copied Can-Edit invite link!' : 'Failed to copy link', ok ? 'success' : 'error');
    });
  }

  if (btnMpCopyView) {
    btnMpCopyView.addEventListener('click', async () => {
      if (!mpHostState) return;
      const url = mpHostState.publicViewUrl || mpHostState.lanViewUrl || mpHostState.viewInviteUrl;
      if (!url) return showToast('No active view invite URL', 'error');
      const ok = await copyTextToClipboard(url);
      showToast(ok ? '👁️ Copied Can-View invite link!' : 'Failed to copy link', ok ? 'success' : 'error');
    });
  }

  if (btnMpRotate) {
    btnMpRotate.addEventListener('click', async () => {
      const res = await api('/api/multiplayer/tokens/rotate', { method: 'POST', body: JSON.stringify({}) });
      if (res && res.success) {
        mpHostState = res;
        renderMultiplayerView();
        showToast('🔄 Invite links rotated (existing guests stay connected).', 'success');
      }
    });
  }

  if (btnMpTunnelStart) {
    btnMpTunnelStart.addEventListener('click', async () => {
      btnMpTunnelStart.disabled = true;
      btnMpTunnelStart.textContent = '⏳ Starting cloudflared...';
      try {
        const res = await api('/api/multiplayer/tunnel/start', { method: 'POST', body: JSON.stringify({}) });
        if (res && res.success) {
          mpHostState = res;
          renderMultiplayerView();
          showToast('🌐 Public Cloudflare tunnel active!', 'success');
        } else {
          if (res) {
            mpHostState = res;
            renderMultiplayerView();
          }
          showToast((res && (res.tunnel?.error || res.error)) || 'Failed to start cloudflared', 'error');
        }
      } finally {
        btnMpTunnelStart.disabled = false;
        btnMpTunnelStart.textContent = '🌐 Start Free Cloudflare Tunnel';
      }
    });
  }

  if (btnMpTunnelStop) {
    btnMpTunnelStop.addEventListener('click', async () => {
      const res = await api('/api/multiplayer/tunnel/stop', { method: 'POST', body: JSON.stringify({}) });
      if (res) {
        mpHostState = res;
        renderMultiplayerView();
        showToast('Tunnel stopped.', 'info');
      }
    });
  }

  if (btnMpTunnelCustom) {
    btnMpTunnelCustom.addEventListener('click', async () => {
      const publicUrl = mpCustomTunnelInput ? mpCustomTunnelInput.value.trim() : '';
      const res = await api('/api/multiplayer/tunnel/custom', {
        method: 'POST',
        body: JSON.stringify({ publicUrl })
      });
      if (res && res.success) {
        mpHostState = res;
        renderMultiplayerView();
        showToast('🌐 Custom tunnel URL applied!', 'success');
      } else {
        showToast((res && res.error) || 'Invalid tunnel URL', 'error');
      }
    });
  }

  if (mpToggleApproval) {
    mpToggleApproval.addEventListener('change', async () => {
      const res = await api('/api/multiplayer/settings', {
        method: 'POST',
        body: JSON.stringify({ requireHostApproval: mpToggleApproval.checked })
      });
      if (res && res.success) {
        mpHostState = res;
        renderMultiplayerView();
      }
    });
  }

  if (mpToggleViewerChat) {
    mpToggleViewerChat.addEventListener('change', async () => {
      const res = await api('/api/multiplayer/settings', {
        method: 'POST',
        body: JSON.stringify({ allowViewerChat: mpToggleViewerChat.checked })
      });
      if (res && res.success) {
        mpHostState = res;
        renderMultiplayerView();
      }
    });
  }

  if (mpModeChat && mpModePrompt) {
    mpModeChat.addEventListener('click', () => {
      mpComposerMode = 'chat';
      mpModeChat.classList.add('active');
      mpModePrompt.classList.remove('active');
    });
    mpModePrompt.addEventListener('click', () => {
      mpComposerMode = 'prompt';
      mpModePrompt.classList.add('active');
      mpModeChat.classList.remove('active');
    });
  }

  async function sendHostComposerMessage() {
    if (!mpComposerInput) return;
    const text = mpComposerInput.value.trim();
    if (!text) return;
    mpComposerInput.value = '';
    await api('/api/multiplayer/chat', {
      method: 'POST',
      body: JSON.stringify({ content: text, asPrompt: mpComposerMode === 'prompt' })
    });
  }

  if (btnMpSend) {
    btnMpSend.addEventListener('click', sendHostComposerMessage);
  }
  if (mpComposerInput) {
    mpComposerInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendHostComposerMessage();
      }
    });
  }
});
