(function () {
  'use strict';

  const SESSION_STORAGE_KEY = 'cc_mp_session';
  const RECONNECT_DELAYS = [1000, 2000, 5000, 10000];
  const TYPING_THROTTLE_MS = 2000;
  const TYPING_IDLE_MS = 2500;

  const state = {
    sessionToken: '',
    inviteToken: '',
    roomId: '',
    participantId: '',
    displayName: '',
    role: 'viewer',
    workspaceName: 'Workspace',
    settings: {
      requireHostApproval: true,
      allowViewerChat: true,
      maxParticipants: 10
    },
    participants: [],
    messages: [],
    pendingPrompts: [],
    agentStatus: 'idle',
    agentMode: 'antigravity',
    diffSummary: null,
    selectedDiffPath: '__all__',
    collapsedDiffPaths: new Set(),
    composerMode: 'chat',
    composerAttachments: [],
    compassContext: null,
    slashCommands: [],
    slashCommandsLoaded: false,
    slashCommandsLoading: false,
    slashPaletteOpen: false,
    slashOpenedByTyping: false,
    slashActiveIndex: 0,
    slashCategory: 'all',
    slashQuery: '',
    activeContextTab: 'prompts',
    contextSearch: '',
    filesTreeRaw: [],
    filesLoaded: false,
    filesFilter: '',
    collapsedDirs: new Set(),
    selectedFilePath: '',
    activeSubtab: 'diffs',
    activeMobileTab: 'chat',
    ws: null,
    reconnectAttempt: 0,
    reconnectTimer: null,
    intentionalLeave: false,
    roomClosed: false,
    lastTypingSentAt: 0,
    typingIdleTimer: null,
    isTypingActive: false,
    toastTimer: null
  };

  // DOM References
  const dom = {
    toast: document.getElementById('mp-toast'),
    joinScreen: document.getElementById('join-screen'),
    joinForm: document.getElementById('join-form'),
    joinToken: document.getElementById('join-token'),
    joinName: document.getElementById('join-name'),
    joinPasscode: document.getElementById('join-passcode'),
    joinSubmitBtn: document.getElementById('join-submit-btn'),
    joinError: document.getElementById('join-error'),
    resumeStatus: document.getElementById('resume-status'),

    roomScreen: document.getElementById('room-screen'),
    workspaceName: document.getElementById('room-workspace-name'),
    connectionPill: document.getElementById('connection-pill'),
    connectionText: document.getElementById('connection-text'),
    rolePill: document.getElementById('role-pill'),
    agentPill: document.getElementById('agent-pill'),
    agentStatusText: document.getElementById('agent-status-text'),
    leaveBtn: document.getElementById('leave-btn'),

    participantsList: document.getElementById('participants-list'),
    typingIndicator: document.getElementById('typing-indicator'),

    mobileTabBar: document.getElementById('mobile-tab-bar'),
    mobileDiffsCount: document.getElementById('mobile-diffs-count'),
    workspaceGrid: document.getElementById('workspace-grid'),

    messagesFeed: document.getElementById('messages-feed'),
    pendingPromptsBar: document.getElementById('pending-prompts-bar'),
    pendingCount: document.getElementById('pending-count'),
    pendingPromptsList: document.getElementById('pending-prompts-list'),

    composerNotice: document.getElementById('composer-notice'),
    composerAttachments: document.getElementById('composer-attachments'),
    modeChatBtn: document.getElementById('mode-chat-btn'),
    modePromptBtn: document.getElementById('mode-prompt-btn'),
    slashTriggerBtn: document.getElementById('slash-trigger-btn'),
    attachContextBtn: document.getElementById('attach-context-btn'),
    composerInput: document.getElementById('composer-input'),
    sendBtn: document.getElementById('send-btn'),
    slashPalette: document.getElementById('slash-palette'),
    slashPaletteList: document.getElementById('slash-palette-list'),
    slashPaletteCount: document.getElementById('slash-palette-count'),

    subtabDiffsBtn: document.getElementById('subtab-diffs-btn'),
    subtabFilesBtn: document.getElementById('subtab-files-btn'),
    diffsFileCount: document.getElementById('diffs-file-count'),
    panelDiffs: document.getElementById('panel-diffs'),
    panelFiles: document.getElementById('panel-files'),
    diffBranchBadge: document.getElementById('diff-branch-badge'),
    diffUpdatedAt: document.getElementById('diff-updated-at'),
    diffsBody: document.getElementById('diffs-body'),

    filesFilterInput: document.getElementById('files-filter-input'),
    filesRefreshBtn: document.getElementById('files-refresh-btn'),
    filesTree: document.getElementById('files-tree'),
    filePreview: document.getElementById('file-preview'),

    contextModal: document.getElementById('context-modal'),
    contextModalClose: document.getElementById('context-modal-close'),
    contextModalDone: document.getElementById('context-modal-done'),
    contextSearchInput: document.getElementById('context-search-input'),
    contextModalList: document.getElementById('context-modal-list'),
    contextSelectionSummary: document.getElementById('context-selection-summary'),

    closedOverlay: document.getElementById('closed-overlay'),
    closedTitle: document.getElementById('closed-title'),
    closedReason: document.getElementById('closed-reason'),
    closedRejoinBtn: document.getElementById('closed-rejoin-btn')
  };

  // ========================
  // Security & Formatting Utilities
  // ========================
  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || Number.isNaN(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function roleLabel(role) {
    if (role === 'host') return 'Host';
    if (role === 'editor') return 'Can edit';
    return 'Can view';
  }

  function showToast(message, isError) {
    if (!dom.toast) return;
    dom.toast.textContent = String(message || '');
    dom.toast.classList.toggle('toast-error', Boolean(isError));
    dom.toast.classList.remove('hidden');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      dom.toast.classList.add('hidden');
    }, 3600);
  }

  function showJoinError(message) {
    if (!message) {
      dom.joinError.classList.add('hidden');
      dom.joinError.textContent = '';
      return;
    }
    dom.joinError.textContent = String(message);
    dom.joinError.classList.remove('hidden');
  }

  // ========================
  // Session Storage & HTTP Helpers
  // ========================
  function loadSavedSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.sessionToken) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveSession() {
    try {
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          sessionToken: state.sessionToken,
          inviteToken: state.inviteToken,
          roomId: state.roomId,
          participantId: state.participantId,
          displayName: state.displayName,
          role: state.role
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  function clearSavedSession() {
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }

  async function apiGet(path) {
    const sep = path.includes('?') ? '&' : '?';
    const url = state.sessionToken
      ? path + sep + 'session=' + encodeURIComponent(state.sessionToken)
      : path;
    const headers = {};
    if (state.sessionToken) {
      headers['Authorization'] = 'Bearer ' + state.sessionToken;
      headers['X-Room-Session'] = state.sessionToken;
    }
    const res = await fetch(url, { method: 'GET', headers: headers });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data: data };
  }

  // ========================
  // Boot & Join Flow
  // ========================
  async function init() {
    const params = new URLSearchParams(window.location.search);
    const urlToken = (params.get('token') || '').trim();
    const urlRoomId = (params.get('roomId') || '').trim();

    if (urlToken) {
      dom.joinToken.value = urlToken;
    }

    bindEvents();

    const saved = loadSavedSession();
    if (saved && saved.sessionToken) {
      const matchesToken = urlToken ? saved.inviteToken === urlToken : true;
      const matchesRoom = urlRoomId ? saved.roomId === urlRoomId : true;
      if (matchesToken && matchesRoom) {
        await attemptResumeSession(saved);
        return;
      }
    }

    showJoinView();
  }

  async function attemptResumeSession(saved) {
    dom.resumeStatus.classList.remove('hidden');
    dom.joinSubmitBtn.disabled = true;
    state.sessionToken = saved.sessionToken;
    state.inviteToken = saved.inviteToken || '';
    state.roomId = saved.roomId || '';
    state.participantId = saved.participantId || '';
    state.displayName = saved.displayName || '';
    state.role = saved.role || 'viewer';

    try {
      const res = await apiGet('/room/snapshot');
      if (res.ok && res.data) {
        const snapshot = res.data.snapshot || res.data;
        if (snapshot && snapshot.active !== false) {
          if (res.data.participantId) state.participantId = res.data.participantId;
          if (res.data.role) state.role = res.data.role;
          if (res.data.participant) {
            state.participantId = res.data.participant.id || state.participantId;
            state.role = res.data.participant.role || state.role;
            state.displayName = res.data.participant.displayName || state.displayName;
          }
          dom.resumeStatus.classList.add('hidden');
          dom.joinSubmitBtn.disabled = false;
          enterRoom(snapshot);
          return;
        }
      }
    } catch {
      // Fall through to join view
    }

    clearSavedSession();
    state.sessionToken = '';
    dom.resumeStatus.classList.add('hidden');
    dom.joinSubmitBtn.disabled = false;
    showJoinView();
  }

  function showJoinView() {
    dom.closedOverlay.classList.add('hidden');
    dom.roomScreen.classList.add('hidden');
    dom.joinScreen.classList.remove('hidden');
  }

  async function handleJoinSubmit(e) {
    e.preventDefault();
    showJoinError('');

    const inviteToken = dom.joinToken.value.trim();
    const displayName = dom.joinName.value.trim();
    const passcode = dom.joinPasscode.value;

    if (!inviteToken) {
      showJoinError('Invite token is required.');
      dom.joinToken.focus();
      return;
    }
    if (!displayName) {
      showJoinError('Display name is required.');
      dom.joinName.focus();
      return;
    }

    dom.joinSubmitBtn.disabled = true;
    dom.joinSubmitBtn.textContent = 'Joining...';

    try {
      const res = await fetch('/room/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteToken: inviteToken,
          displayName: displayName,
          passcode: passcode
        })
      });

      let data = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }

      if (!res.ok || data.error) {
        const errMsg = data.error || data.message || 'Unable to join room (' + res.status + ').';
        showJoinError(errMsg);
        if (errMsg.toLowerCase().includes('passcode')) {
          dom.joinPasscode.focus();
        }
        return;
      }

      const sessionToken = data.sessionToken || data.session || data.token || '';
      if (!sessionToken) {
        showJoinError('Server did not return a session token.');
        return;
      }

      const snapshot = data.snapshot || (data.roomId ? data : null);
      const participant = data.participant || null;

      state.sessionToken = sessionToken;
      state.inviteToken = inviteToken;
      state.displayName = (participant && participant.displayName) || displayName;
      state.participantId = data.participantId || (participant && participant.id) || '';
      state.role = data.role || (participant && participant.role) || 'viewer';
      state.roomId = data.roomId || (snapshot && snapshot.roomId) || '';

      saveSession();

      if (snapshot) {
        enterRoom(snapshot);
      } else {
        const snapRes = await apiGet('/room/snapshot');
        if (!snapRes.ok || !snapRes.data) {
          showJoinError('Joined room, but failed to fetch room snapshot.');
          return;
        }
        enterRoom(snapRes.data.snapshot || snapRes.data);
      }
    } catch {
      showJoinError('Network error while joining room. Please check your connection.');
    } finally {
      dom.joinSubmitBtn.disabled = false;
      dom.joinSubmitBtn.textContent = 'Join Session';
    }
  }

  function enterRoom(snapshot) {
    state.intentionalLeave = false;
    state.roomClosed = false;
    state.reconnectAttempt = 0;
    state.filesLoaded = false;
    state.selectedFilePath = '';
    state.composerAttachments = [];

    dom.closedOverlay.classList.add('hidden');
    dom.joinScreen.classList.add('hidden');
    dom.roomScreen.classList.remove('hidden');

    applySnapshot(snapshot);
    connectWebSocket();
    loadFilesTree();
  }

  // ========================
  // WebSocket Connection & Events
  // ========================
  function setConnectionState(status) {
    dom.connectionPill.classList.remove('status-connected', 'status-reconnecting', 'status-disconnected');
    if (status === 'connected') {
      dom.connectionPill.classList.add('status-connected');
      dom.connectionText.textContent = 'Connected';
    } else if (status === 'reconnecting') {
      dom.connectionPill.classList.add('status-reconnecting');
      dom.connectionText.textContent = 'Reconnecting...';
    } else {
      dom.connectionPill.classList.add('status-disconnected');
      dom.connectionText.textContent = 'Disconnected';
    }
  }

  function connectWebSocket() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.onerror = null;
        state.ws.onmessage = null;
        state.ws.close();
      } catch {
        // Ignore
      }
      state.ws = null;
    }

    if (!state.sessionToken || state.roomClosed || state.intentionalLeave) {
      setConnectionState('disconnected');
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    const wsUrl = proto + window.location.host + '/room/ws?session=' + encodeURIComponent(state.sessionToken);

    setConnectionState(state.reconnectAttempt > 0 ? 'reconnecting' : 'reconnecting');

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }

    state.ws = ws;

    ws.onopen = function () {
      state.reconnectAttempt = 0;
      setConnectionState('connected');
    };

    ws.onmessage = function (event) {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg && msg.type) {
        handleWsEvent(msg);
      }
    };

    ws.onclose = function (event) {
      state.ws = null;
      stopTypingImmediately(false);

      if (event && event.code === 4003) {
        handleSessionTerminated(
          'Removed from Session',
          (event.reason && event.reason.trim()) || 'You were kicked from the session by the host.'
        );
        return;
      }

      if (state.roomClosed || state.intentionalLeave || (event && event.code === 1000)) {
        setConnectionState('disconnected');
        return;
      }

      scheduleReconnect();
    };

    ws.onerror = function () {
      // onclose handles backoff reconnection
    };
  }

  function scheduleReconnect() {
    if (state.roomClosed || state.intentionalLeave) {
      setConnectionState('disconnected');
      return;
    }
    const delay = RECONNECT_DELAYS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS.length - 1)];
    state.reconnectAttempt += 1;
    setConnectionState('reconnecting');

    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      connectWebSocket();
    }, delay);
  }

  function sendWsEvent(type, payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      showToast('Not connected to room. Waiting to reconnect...', true);
      return false;
    }
    state.ws.send(JSON.stringify({ type: type, payload: payload }));
    return true;
  }

  function handleWsEvent(event) {
    const type = event.type;
    const payload = event.payload || {};

    switch (type) {
      case 'room:snapshot':
        applySnapshot(payload);
        break;

      case 'presence:update':
        state.participants = Array.isArray(payload.participants) ? payload.participants : [];
        syncSelfFromParticipants();
        renderParticipants();
        renderHeaderStatus();
        updateComposerPermissions();
        break;

      case 'message:new':
        if (payload.message) {
          upsertMessage(payload.message);
        }
        break;

      case 'prompt:queued':
        if (payload.pending) {
          upsertPendingPrompt(payload.pending);
          renderPendingPrompts();
        }
        break;

      case 'prompt:resolved':
        if (payload.promptId) {
          state.pendingPrompts = state.pendingPrompts.filter(function (p) {
            return p.id !== payload.promptId;
          });
          renderPendingPrompts();
          if (payload.status === 'rejected') {
            showToast(
              'Prompt rejected' + (payload.reason ? ': ' + payload.reason : ''),
              true
            );
          }
        }
        break;

      case 'agent:status':
        state.agentStatus = payload.status || 'idle';
        state.agentMode = payload.mode || state.agentMode;
        renderHeaderStatus();
        break;

      case 'agent:output':
        if (payload.message) {
          upsertMessage(payload.message);
        }
        break;

      case 'workspace:diff_updated':
        state.diffSummary = payload;
        renderDiffs();
        break;

      case 'role:changed':
        if (payload.participantId && payload.role) {
          state.participants = state.participants.map(function (p) {
            return p.id === payload.participantId ? Object.assign({}, p, { role: payload.role }) : p;
          });
          if (payload.participantId === state.participantId) {
            state.role = payload.role;
            saveSession();
            showToast('Your role was updated to: ' + roleLabel(payload.role));
          }
          renderParticipants();
          renderHeaderStatus();
          updateComposerPermissions();
        }
        break;

      case 'room:closed':
        handleSessionTerminated(
          'Room Closed',
          payload.reason || 'The host has ended this multiplayer session.'
        );
        break;

      case 'error':
        showToast(payload.message || 'Room error (' + (payload.code || 'error') + ')', true);
        break;
    }
  }

  function handleSessionTerminated(title, reason) {
    state.roomClosed = true;
    state.intentionalLeave = false;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    clearSavedSession();
    setConnectionState('disconnected');

    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.close();
      } catch {
        // Ignore
      }
      state.ws = null;
    }

    dom.closedTitle.textContent = title || 'Session Ended';
    dom.closedReason.textContent = reason || 'This session is no longer active.';
    dom.closedOverlay.classList.remove('hidden');
  }

  function leaveRoom() {
    const tokenToLeave = state.sessionToken;
    state.intentionalLeave = true;
    stopTypingImmediately(true);
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    clearSavedSession();
    if (tokenToLeave) {
      try {
        fetch('/room/leave?session=' + encodeURIComponent(tokenToLeave), {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + tokenToLeave,
            'X-Room-Session': tokenToLeave
          },
          keepalive: true
        }).catch(function () {});
      } catch {
        // Ignore network errors during leave
      }
    }
    if (state.ws) {
      try {
        state.ws.close(1000, 'Left room');
      } catch {
        // Ignore
      }
      state.ws = null;
    }
    state.sessionToken = '';
    setConnectionState('disconnected');
    showJoinView();
  }

  // ========================
  // Snapshot & State Sync
  // ========================
  function applySnapshot(snapshot) {
    if (!snapshot) return;
    if (snapshot.active === false) {
      handleSessionTerminated('Room Closed', 'This multiplayer session has ended.');
      return;
    }

    state.roomId = snapshot.roomId || state.roomId;
    state.workspaceName = snapshot.workspaceName || snapshot.workspacePath || 'Workspace';
    state.settings = Object.assign(
      { requireHostApproval: true, allowViewerChat: true, maxParticipants: 10 },
      snapshot.settings || {}
    );
    state.participants = Array.isArray(snapshot.participants) ? snapshot.participants : [];
    state.messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    state.pendingPrompts = Array.isArray(snapshot.pendingPrompts)
      ? snapshot.pendingPrompts.filter(function (p) { return p.status === 'pending'; })
      : [];
    state.agentStatus = snapshot.agentStatus || 'idle';
    state.agentMode = snapshot.agentMode || 'antigravity';
    state.diffSummary = snapshot.diffSummary || null;

    syncSelfFromParticipants();
    saveSession();

    renderHeaderStatus();
    renderParticipants();
    renderAllMessages();
    renderPendingPrompts();
    updateComposerPermissions();
    renderComposerAttachments();
    renderDiffs();

    if (!state.slashCommandsLoaded && !state.slashCommandsLoading && state.sessionToken) {
      loadSlashCommands();
    }
  }

  function syncSelfFromParticipants() {
    if (!state.participants.length) return;
    let me = null;
    if (state.participantId) {
      me = state.participants.find(function (p) { return p.id === state.participantId; });
    }
    if (!me && state.displayName) {
      me = state.participants.find(function (p) { return p.displayName === state.displayName && p.connected; });
    }
    if (me) {
      state.participantId = me.id;
      state.role = me.role;
      state.displayName = me.displayName;
    }
  }

  // ========================
  // Header & Participants Rendering
  // ========================
  function renderHeaderStatus() {
    dom.workspaceName.textContent = state.workspaceName || 'Workspace';
    dom.workspaceName.title = state.workspaceName || 'Workspace';

    dom.rolePill.className = 'status-pill role-' + (state.role || 'viewer');
    dom.rolePill.textContent = roleLabel(state.role);

    const isThinking = state.agentStatus === 'thinking';
    dom.agentPill.className = 'status-pill ' + (isThinking ? 'agent-thinking' : 'agent-idle');
    dom.agentStatusText.textContent = isThinking ? 'Agent thinking...' : 'AI Idle';
  }

  function renderParticipants() {
    if (!state.participants.length) {
      dom.participantsList.innerHTML = '<span class="participant-chip">No active participants</span>';
      dom.typingIndicator.classList.add('hidden');
      return;
    }

    const html = state.participants
      .map(function (p) {
        const offlineCls = p.connected ? '' : ' is-offline';
        const isMe = p.id === state.participantId;
        const roleCls = p.role === 'host' ? 'badge-host' : p.role === 'editor' ? 'badge-editor' : '';
        return (
          '<span class="participant-chip' + offlineCls + '" title="' + escapeHtml(roleLabel(p.role)) + '">' +
          '<span class="participant-dot" aria-hidden="true"></span>' +
          '<span class="participant-name">' + escapeHtml(p.displayName) + (isMe ? ' (you)' : '') + '</span>' +
          '<span class="participant-role-badge ' + roleCls + '">' + escapeHtml(p.role) + '</span>' +
          '</span>'
        );
      })
      .join('');

    dom.participantsList.innerHTML = html;

    const typers = state.participants.filter(function (p) {
      return p.typing && p.connected && p.id !== state.participantId;
    });

    if (typers.length === 0) {
      dom.typingIndicator.classList.add('hidden');
      dom.typingIndicator.textContent = '';
    } else if (typers.length === 1) {
      dom.typingIndicator.textContent = typers[0].displayName + ' is typing...';
      dom.typingIndicator.classList.remove('hidden');
    } else if (typers.length === 2) {
      dom.typingIndicator.textContent = typers[0].displayName + ', ' + typers[1].displayName + ' are typing...';
      dom.typingIndicator.classList.remove('hidden');
    } else {
      dom.typingIndicator.textContent = typers.length + ' people are typing...';
      dom.typingIndicator.classList.remove('hidden');
    }
  }

  // ========================
  // Messages & Pending Prompts Rendering
  // ========================
  function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  }

  function scrollToBottom(el) {
    el.scrollTop = el.scrollHeight;
  }

  function formatInlineMarkdown(rawText) {
    const str = String(rawText || '');
    const codeTokens = [];
    const withCodeTokens = str.replace(/`([^`\n]+)`/g, function (_m, inner) {
      const idx = codeTokens.length;
      codeTokens.push('<code class="msg-inline-code">' + escapeHtml(inner) + '</code>');
      return '\u0000CODE' + idx + '\u0000';
    });

    const linkTokens = [];
    const withLinkTokens = withCodeTokens.replace(
      /\[([^\]]+)\]\(([^)\s]+)\)/g,
      function (_m, label, href) {
        const idx = linkTokens.length;
        const cleanHref = String(href || '').trim();
        if (/^https?:\/\//i.test(cleanHref)) {
          linkTokens.push(
            '<a class="msg-link" href="' +
              escapeHtml(cleanHref) +
              '" target="_blank" rel="noopener noreferrer">' +
              escapeHtml(label) +
              '</a>'
          );
        } else {
          linkTokens.push(
            '<code class="msg-file-ref" title="' +
              escapeHtml(cleanHref) +
              '">' +
              escapeHtml(label) +
              '</code>'
          );
        }
        return '\u0000LINK' + idx + '\u0000';
      }
    );

    let html = escapeHtml(withLinkTokens);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, '$1<em>$2</em>');
    html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    html = html.replace(/\u0000LINK(\d+)\u0000/g, function (_m, idx) {
      return linkTokens[Number(idx)] || '';
    });
    html = html.replace(/\u0000CODE(\d+)\u0000/g, function (_m, idx) {
      return codeTokens[Number(idx)] || '';
    });
    return html;
  }

  function renderMarkdownSegment(segment) {
    const lines = String(segment || '').replace(/\r\n/g, '\n').split('\n');
    let out = '';
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out += '<hr class="msg-hr">';
        i += 1;
        continue;
      }

      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        out +=
          '<h' +
          (level + 2 <= 6 ? level + 2 : 6) +
          ' class="msg-heading msg-h' +
          level +
          '">' +
          formatInlineMarkdown(headingMatch[2]) +
          '</h' +
          (level + 2 <= 6 ? level + 2 : 6) +
          '>';
        i += 1;
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          quoteLines.push(formatInlineMarkdown(lines[i].trim().replace(/^>\s?/, '')));
          i += 1;
        }
        out += '<blockquote class="msg-quote">' + quoteLines.join('<br>') + '</blockquote>';
        continue;
      }

      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          items.push('<li>' + formatInlineMarkdown(lines[i].trim().replace(/^[-*]\s+/, '')) + '</li>');
          i += 1;
        }
        out += '<ul class="msg-list">' + items.join('') + '</ul>';
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push('<li>' + formatInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, '')) + '</li>');
          i += 1;
        }
        out += '<ol class="msg-list msg-list-ordered">' + items.join('') + '</ol>';
        continue;
      }

      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (
          !cur ||
          /^(?:-{3,}|\*{3,}|_{3,})$/.test(cur) ||
          /^(#{1,4})\s+/.test(cur) ||
          /^>\s?/.test(cur) ||
          /^[-*]\s+/.test(cur) ||
          /^\d+\.\s+/.test(cur)
        ) {
          break;
        }
        paraLines.push(formatInlineMarkdown(lines[i]));
        i += 1;
      }
      if (paraLines.length > 0) {
        out += '<p class="msg-para">' + paraLines.join('<br>') + '</p>';
      }
    }

    return out;
  }

  function renderSafeMessageBody(content) {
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
        out += '<pre class="msg-code-block"><code>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>';
      } else if (parts[i]) {
        const segmentHtml = renderMarkdownSegment(parts[i]);
        if (segmentHtml) {
          out += '<div class="msg-text-segment">' + segmentHtml + '</div>';
        }
      }
    }
    return out;
  }

  function renderAttachmentsHtml(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return '';
    const cards = attachments
      .map(function (att) {
        return (
          '<div class="compass-card">' +
          '<div class="compass-card-top">' +
          '<span class="compass-source-pill">' + escapeHtml(att.source || 'context') + '</span>' +
          '<span class="compass-card-title">' + escapeHtml(att.title || '') + '</span>' +
          '</div>' +
          (att.summary
            ? '<div class="compass-card-summary">' + escapeHtml(att.summary) + '</div>'
            : '') +
          '</div>'
        );
      })
      .join('');
    return '<div class="msg-attachments">' + cards + '</div>';
  }

  function buildMessageHtml(msg) {
    const kind = msg.kind || 'chat';
    const timeStr = formatTime(msg.createdAt);

    if (kind === 'system') {
      return (
        '<article class="msg-card msg-kind-system" data-msg-id="' + escapeHtml(msg.id) + '">' +
        '<span>' + escapeHtml(msg.content) + '</span>' +
        (timeStr ? '<span class="msg-time">' + escapeHtml(timeStr) + '</span>' : '') +
        '</article>'
      );
    }

    const isMe = msg.authorId && msg.authorId === state.participantId;
    const roleCls = msg.authorRole === 'host' ? 'badge-host' : msg.authorRole === 'editor' ? 'badge-editor' : '';
    let kindBadge = '';
    if (kind === 'prompt') {
      kindBadge = '<span class="msg-kind-badge kind-prompt">AI Prompt</span>';
    } else if (kind === 'agent') {
      kindBadge = '<span class="msg-kind-badge kind-agent">AI Agent</span>';
    } else if (kind === 'context') {
      kindBadge = '<span class="msg-kind-badge kind-context">Compass Context</span>';
    }

    return (
      '<article class="msg-card msg-kind-' + escapeHtml(kind) + '" data-msg-id="' + escapeHtml(msg.id) + '">' +
      '<div class="msg-header">' +
      '<span class="msg-author">' + escapeHtml(msg.authorName || 'Guest') + '</span>' +
      (isMe ? '<span class="msg-self-tag">(you)</span>' : '') +
      '<span class="participant-role-badge ' + roleCls + '">' + escapeHtml(msg.authorRole || 'viewer') + '</span>' +
      kindBadge +
      (timeStr ? '<span class="msg-time">' + escapeHtml(timeStr) + '</span>' : '') +
      '</div>' +
      (msg.content ? '<div class="msg-body">' + renderSafeMessageBody(msg.content) + '</div>' : '') +
      renderAttachmentsHtml(msg.attachments) +
      '</article>'
    );
  }

  function renderAllMessages() {
    if (!state.messages.length) {
      dom.messagesFeed.innerHTML =
        '<div class="empty-feed-state">No messages yet. Say hello to the team or share Code Compass context.</div>';
      return;
    }
    dom.messagesFeed.innerHTML = state.messages.map(buildMessageHtml).join('');
    scrollToBottom(dom.messagesFeed);
  }

  function upsertMessage(msg) {
    if (!msg || !msg.id) return;
    const wasNearBottom = isNearBottom(dom.messagesFeed);
    const idx = state.messages.findIndex(function (m) { return m.id === msg.id; });
    if (idx !== -1) {
      state.messages[idx] = msg;
      renderAllMessages();
      return;
    }

    if (state.messages.length === 0) {
      dom.messagesFeed.innerHTML = '';
    }
    state.messages.push(msg);
    dom.messagesFeed.insertAdjacentHTML('beforeend', buildMessageHtml(msg));

    if (wasNearBottom || msg.authorId === state.participantId) {
      scrollToBottom(dom.messagesFeed);
    }
  }

  function upsertPendingPrompt(pending) {
    if (!pending || !pending.id) return;
    if (pending.status && pending.status !== 'pending') return;
    const idx = state.pendingPrompts.findIndex(function (p) { return p.id === pending.id; });
    if (idx !== -1) {
      state.pendingPrompts[idx] = pending;
    } else {
      state.pendingPrompts.push(pending);
    }
  }

  function renderPendingPrompts() {
    const active = state.pendingPrompts.filter(function (p) {
      return !p.status || p.status === 'pending';
    });

    if (active.length === 0) {
      dom.pendingPromptsBar.classList.add('hidden');
      dom.pendingPromptsList.innerHTML = '';
      dom.pendingCount.textContent = '0';
      return;
    }

    dom.pendingCount.textContent = String(active.length);
    dom.pendingPromptsList.innerHTML = active
      .map(function (p) {
        return (
          '<div class="pending-item">' +
          '<span class="pending-author">' + escapeHtml(p.authorName || 'Guest') + ':</span>' +
          '<span class="pending-text" title="' + escapeHtml(p.prompt) + '">' + escapeHtml(p.prompt) + '</span>' +
          '</div>'
        );
      })
      .join('');
    dom.pendingPromptsBar.classList.remove('hidden');
  }

  // ========================
  // Composer, Permissions & Typing
  // ========================
  function setComposerMode(mode) {
    if (mode === 'prompt' && state.role === 'viewer') {
      showToast('Viewers cannot submit AI Agent prompts.', true);
      return;
    }
    state.composerMode = mode === 'prompt' ? 'prompt' : 'chat';
    dom.modeChatBtn.classList.toggle('active', state.composerMode === 'chat');
    dom.modePromptBtn.classList.toggle('active', state.composerMode === 'prompt');
    dom.composerInput.placeholder =
      state.composerMode === 'prompt'
        ? "Ask the Host's AI Agent... Type / for skills & commands (Enter to send, Shift+Enter for newline)"
        : 'Write a message to the team... (Enter to send, Shift+Enter for newline)';
    updateComposerPermissions();
  }

  function updateComposerPermissions() {
    const isViewer = state.role === 'viewer';
    const allowViewerChat = state.settings.allowViewerChat !== false;
    const chatBlocked = isViewer && !allowViewerChat;

    dom.modePromptBtn.disabled = isViewer;
    dom.modePromptBtn.title = isViewer
      ? 'Viewers cannot submit AI prompts (Can view only)'
      : "Send prompt to Host's AI Agent";

    if (dom.slashTriggerBtn) {
      dom.slashTriggerBtn.disabled = isViewer;
      dom.slashTriggerBtn.title = isViewer
        ? 'Only Can-Edit participants can run AI slash commands'
        : 'Browse / slash commands, skills, and prompts';
    }

    if (isViewer && state.composerMode === 'prompt') {
      state.composerMode = 'chat';
      dom.modeChatBtn.classList.add('active');
      dom.modePromptBtn.classList.remove('active');
    }

    if (isViewer && state.slashPaletteOpen) {
      closeSlashPalette();
    }

    dom.composerInput.disabled = chatBlocked;
    dom.attachContextBtn.disabled = chatBlocked;
    dom.sendBtn.disabled = chatBlocked;

    if (chatBlocked) {
      dom.composerNotice.textContent = 'Read-only view: Host has disabled chat for viewers.';
      dom.composerNotice.classList.remove('hidden');
    } else if (isViewer) {
      dom.composerNotice.textContent = 'Viewer mode: Team Chat is enabled, Ask AI Agent is disabled.';
      dom.composerNotice.classList.remove('hidden');
    } else if (state.composerMode === 'prompt' && state.role === 'editor' && state.settings.requireHostApproval) {
      dom.composerNotice.textContent = 'AI prompts are queued for Host approval before running.';
      dom.composerNotice.classList.remove('hidden');
    } else {
      dom.composerNotice.classList.add('hidden');
      dom.composerNotice.textContent = '';
    }
  }

  function renderComposerAttachments() {
    if (!state.composerAttachments.length) {
      dom.composerAttachments.classList.add('hidden');
      dom.composerAttachments.innerHTML = '';
      return;
    }

    dom.composerAttachments.innerHTML = state.composerAttachments
      .map(function (att, index) {
        return (
          '<span class="attachment-chip">' +
          '<span>[' + escapeHtml(att.source) + '] ' + escapeHtml(att.title) + '</span>' +
          '<button type="button" class="attachment-chip-remove" data-remove-att="' + index + '" aria-label="Remove attachment">&times;</button>' +
          '</span>'
        );
      })
      .join('');
    dom.composerAttachments.classList.remove('hidden');
  }

  function handleTypingActivity() {
    if (dom.composerInput.disabled) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;

    const hasText = dom.composerInput.value.trim().length > 0;
    if (!hasText) {
      stopTypingImmediately(true);
      return;
    }

    const now = Date.now();
    if (!state.isTypingActive || now - state.lastTypingSentAt >= TYPING_THROTTLE_MS) {
      state.isTypingActive = true;
      state.lastTypingSentAt = now;
      state.ws.send(JSON.stringify({ type: 'typing:state', payload: { typing: true } }));
    }

    if (state.typingIdleTimer) clearTimeout(state.typingIdleTimer);
    state.typingIdleTimer = setTimeout(function () {
      stopTypingImmediately(true);
    }, TYPING_IDLE_MS);
  }

  function stopTypingImmediately(emitFalse) {
    if (state.typingIdleTimer) {
      clearTimeout(state.typingIdleTimer);
      state.typingIdleTimer = null;
    }
    if (emitFalse && state.isTypingActive && state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'typing:state', payload: { typing: false } }));
    }
    state.isTypingActive = false;
  }

  function submitComposer() {
    if (dom.composerInput.disabled) return;

    const text = dom.composerInput.value.trim();
    const attachments = state.composerAttachments.slice();

    if (state.composerMode === 'prompt') {
      if (state.role === 'viewer') {
        showToast('Viewers cannot submit AI prompts.', true);
        return;
      }
      if (!text) {
        showToast('Enter a prompt for the AI Agent.', true);
        return;
      }
      const payload = { prompt: text };
      if (attachments.length) payload.attachments = attachments;
      if (!sendWsEvent('prompt:submit', payload)) return;
    } else {
      if (!text && attachments.length === 0) return;
      if (!text && attachments.length > 0) {
        let allSent = true;
        for (let i = 0; i < attachments.length; i += 1) {
          if (!sendWsEvent('context:attach', { attachment: attachments[i] })) {
            allSent = false;
            break;
          }
        }
        if (!allSent) return;
      } else {
        const payload = { content: text };
        if (attachments.length) payload.attachments = attachments;
        if (!sendWsEvent('chat:send', payload)) return;
      }
    }

    dom.composerInput.value = '';
    state.composerAttachments = [];
    closeSlashPalette();
    renderComposerAttachments();
    stopTypingImmediately(true);
  }

  // ========================
  // Slash Commands & Skills Palette
  // ========================
  async function loadSlashCommands() {
    if (state.slashCommandsLoading || !state.sessionToken) return;
    state.slashCommandsLoading = true;
    try {
      const res = await apiGet('/room/commands');
      if (res.ok && res.data && Array.isArray(res.data.commands)) {
        state.slashCommands = res.data.commands;
        state.slashCommandsLoaded = true;
      }
    } catch {
      // Non-fatal; retry next time palette opens
    } finally {
      state.slashCommandsLoading = false;
      if (state.slashPaletteOpen) {
        renderSlashPalette();
      }
    }
  }

  function getFilteredSlashCommands() {
    const cat = state.slashCategory || 'all';
    const query = (state.slashQuery || '').trim().toLowerCase();
    const list = (state.slashCommands || []).filter(function (item) {
      if (cat !== 'all' && item.kind !== cat) return false;
      if (!query) return true;
      return (
        (item.command || '').toLowerCase().includes(query) ||
        (item.label || '').toLowerCase().includes(query) ||
        (item.description || '').toLowerCase().includes(query)
      );
    });

    if (query) {
      list.sort(function (a, b) {
        const aPrefix = (a.command || '').toLowerCase().startsWith(query) ? 0 : 1;
        const bPrefix = (b.command || '').toLowerCase().startsWith(query) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        return (a.command || '').localeCompare(b.command || '');
      });
    }
    return list;
  }

  function openSlashPalette(query, openedByTyping) {
    if (!dom.slashPalette) return;
    state.slashQuery = typeof query === 'string' ? query : '';
    state.slashOpenedByTyping = Boolean(openedByTyping);
    state.slashActiveIndex = 0;
    state.slashPaletteOpen = true;
    dom.slashPalette.classList.remove('hidden');

    if (!state.slashCommandsLoaded && !state.slashCommandsLoading) {
      dom.slashPaletteList.innerHTML = '<div class="empty-panel-state">Loading skills &amp; commands...</div>';
      dom.slashPaletteCount.textContent = '...';
      loadSlashCommands();
      return;
    }
    renderSlashPalette();
  }

  function closeSlashPalette() {
    if (!dom.slashPalette) return;
    state.slashPaletteOpen = false;
    state.slashOpenedByTyping = false;
    dom.slashPalette.classList.add('hidden');
  }

  function renderSlashPalette() {
    if (!dom.slashPaletteList || !dom.slashPaletteCount) return;
    const filtered = getFilteredSlashCommands();
    dom.slashPaletteCount.textContent = String(filtered.length);

    if (!filtered.length) {
      dom.slashPaletteList.innerHTML = '<div class="empty-panel-state">No matching skills or commands.</div>';
      return;
    }

    const visible = filtered.slice(0, 60);
    if (state.slashActiveIndex >= visible.length) {
      state.slashActiveIndex = 0;
    }

    dom.slashPaletteList.innerHTML = visible
      .map(function (item, idx) {
        const activeCls = idx === state.slashActiveIndex ? ' active' : '';
        return (
          '<button type="button" class="slash-item' + activeCls + '"' +
          ' role="option" aria-selected="' + (idx === state.slashActiveIndex ? 'true' : 'false') + '"' +
          ' data-slash-command="' + escapeHtml(item.command) + '">' +
          '<div class="slash-item-top">' +
          '<span class="slash-cmd-name">/' + escapeHtml(item.command) + '</span>' +
          (item.argHint ? '<span class="slash-arg-hint">' + escapeHtml(item.argHint) + '</span>' : '') +
          '<span class="slash-kind-badge kind-' + escapeHtml(item.kind) + '">' + escapeHtml(item.kind) + '</span>' +
          '</div>' +
          (item.description ? '<div class="slash-item-desc">' + escapeHtml(item.description) + '</div>' : '') +
          '</button>'
        );
      })
      .join('');

    const activeEl = dom.slashPaletteList.querySelector('.slash-item.active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function selectSlashCommand(item) {
    if (!item) return;
    if (state.role === 'viewer') {
      showToast('Only Can-Edit participants can run AI slash commands.', true);
      closeSlashPalette();
      return;
    }

    setComposerMode('prompt');

    if (item.kind === 'prompt' && item.template) {
      dom.composerInput.value = item.template;
      showToast('Loaded prompt: ' + (item.label || item.command), false);
    } else {
      dom.composerInput.value = '/' + item.command + ' ';
    }

    closeSlashPalette();
    dom.composerInput.focus();
    const len = dom.composerInput.value.length;
    if (typeof dom.composerInput.setSelectionRange === 'function') {
      dom.composerInput.setSelectionRange(len, len);
    }
  }

  // ========================
  // Attach Context Modal
  // ========================
  async function openContextModal() {
    if (dom.attachContextBtn.disabled) return;
    dom.contextModal.classList.remove('hidden');
    dom.contextSearchInput.value = state.contextSearch;
    updateContextSelectionSummary();

    if (!state.compassContext) {
      dom.contextModalList.innerHTML = '<div class="empty-panel-state">Loading Code Compass context...</div>';
      try {
        const res = await apiGet('/room/compass-context');
        if (res.ok && res.data) {
          state.compassContext = res.data;
        } else {
          dom.contextModalList.innerHTML =
            '<div class="file-error-box">Could not load Compass context (' + escapeHtml(res.status) + ').</div>';
          return;
        }
      } catch {
        dom.contextModalList.innerHTML =
          '<div class="file-error-box">Network error while loading Compass context.</div>';
        return;
      }
    }
    renderContextModalList();
  }

  function closeContextModal() {
    dom.contextModal.classList.add('hidden');
  }

  function updateContextSelectionSummary() {
    const count = state.composerAttachments.length;
    dom.contextSelectionSummary.textContent =
      count === 0 ? 'Click an item to attach to your message' : count + ' item(s) attached to message';
  }

  function getContextItemsForActiveTab() {
    const ctx = state.compassContext || {};
    const tab = state.activeContextTab;
    const query = state.contextSearch.trim().toLowerCase();
    let items = [];

    if (tab === 'prompts') {
      items = (ctx.prompts || []).map(function (p) {
        return {
          source: 'prompt',
          id: p.id,
          title: p.title || 'Untitled Prompt',
          meta: p.category || 'Prompt',
          summary: p.description || (p.template ? p.template.slice(0, 160) : '')
        };
      });
    } else if (tab === 'roadmap') {
      items = (ctx.roadmapFeatures || []).map(function (f) {
        return {
          source: 'roadmap',
          id: f.id,
          title: f.title || 'Untitled Feature',
          meta: [f.priority, f.status].filter(Boolean).join(' · '),
          summary: f.description || ''
        };
      });
    } else if (tab === 'ideation') {
      items = (ctx.ideationFindings || []).map(function (item) {
        return {
          source: 'ideation',
          id: item.id,
          title: item.title || 'Untitled Finding',
          meta: [item.pillar, item.severity].filter(Boolean).join(' · '),
          summary: item.description || ''
        };
      });
    }

    if (!query) return items;
    return items.filter(function (item) {
      return (
        item.title.toLowerCase().includes(query) ||
        item.summary.toLowerCase().includes(query) ||
        item.meta.toLowerCase().includes(query)
      );
    });
  }

  function renderContextModalList() {
    const items = getContextItemsForActiveTab();
    if (!items.length) {
      dom.contextModalList.innerHTML = '<div class="empty-panel-state">No matching items found.</div>';
      return;
    }

    dom.contextModalList.innerHTML = items
      .map(function (item) {
        const isSelected = state.composerAttachments.some(function (att) {
          return att.source === item.source && att.id === item.id;
        });
        return (
          '<button type="button" class="context-item-card' + (isSelected ? ' selected' : '') + '"' +
          ' data-ctx-source="' + escapeHtml(item.source) + '"' +
          ' data-ctx-id="' + escapeHtml(item.id) + '">' +
          '<div class="context-item-head">' +
          '<span class="context-item-title">' + escapeHtml(item.title) + '</span>' +
          '<span class="context-item-meta">' + escapeHtml(item.meta) + '</span>' +
          '</div>' +
          (item.summary ? '<div class="context-item-desc">' + escapeHtml(item.summary) + '</div>' : '') +
          '</button>'
        );
      })
      .join('');
  }

  function toggleContextAttachment(source, id) {
    const existingIdx = state.composerAttachments.findIndex(function (att) {
      return att.source === source && att.id === id;
    });

    if (existingIdx !== -1) {
      state.composerAttachments.splice(existingIdx, 1);
    } else {
      const items = getContextItemsForActiveTab();
      const match = items.find(function (item) {
        return item.source === source && item.id === id;
      });
      if (match) {
        state.composerAttachments.push({
          source: match.source,
          id: match.id,
          title: match.title,
          summary: match.summary
        });
      }
    }

    renderComposerAttachments();
    updateContextSelectionSummary();
    renderContextModalList();
  }

  // ========================
  // Right Pane: Live Diffs
  // ========================
  function countDiffStats(diffText) {
    const lines = String(diffText || '').split(/\r?\n/);
    let adds = 0;
    let dels = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('+') && !line.startsWith('+++')) {
        adds += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        dels += 1;
      }
    }
    return { adds: adds, dels: dels };
  }

  function colorizeUnifiedDiff(diffText) {
    const lines = String(diffText || '').split(/\r?\n/);
    return lines
      .map(function (line) {
        let cls = 'diff-line';
        if (line.startsWith('@@')) {
          cls += ' diff-line-hunk';
        } else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
          cls += ' diff-line-meta';
        } else if (line.startsWith('+')) {
          cls += ' diff-line-add';
        } else if (line.startsWith('-')) {
          cls += ' diff-line-del';
        }
        return '<span class="' + cls + '">' + escapeHtml(line || ' ') + '</span>';
      })
      .join('');
  }

  function renderDiffs(options) {
    const preserveScroll = Boolean(options && options.preserveScroll);
    const prevViewerEl = preserveScroll ? dom.diffsBody.querySelector('.diff-viewer-scroll') : null;
    const prevBarEl = preserveScroll ? dom.diffsBody.querySelector('.diff-files-bar') : null;
    const prevViewerScrollTop = prevViewerEl ? prevViewerEl.scrollTop : 0;
    const prevBarScrollTop = prevBarEl ? prevBarEl.scrollTop : 0;

    const diff = state.diffSummary;
    if (!diff) {
      dom.diffBranchBadge.textContent = 'No branch';
      dom.diffUpdatedAt.textContent = '';
      dom.diffsFileCount.textContent = '0';
      dom.mobileDiffsCount.classList.add('hidden');
      dom.diffsBody.innerHTML = '<div class="empty-panel-state">Waiting for workspace diff snapshot...</div>';
      return;
    }

    const files = Array.isArray(diff.files) ? diff.files : [];
    dom.diffsFileCount.textContent = String(files.length);
    if (files.length > 0) {
      dom.mobileDiffsCount.textContent = String(files.length);
      dom.mobileDiffsCount.classList.remove('hidden');
    } else {
      dom.mobileDiffsCount.classList.add('hidden');
    }

    dom.diffUpdatedAt.textContent = diff.updatedAt ? 'Updated ' + formatTime(diff.updatedAt) : '';

    if (!diff.isGitRepo) {
      dom.diffBranchBadge.textContent = 'Non-Git Workspace';
      dom.diffsBody.innerHTML = '<div class="empty-panel-state">Not a Git repository. Live diffs are unavailable.</div>';
      return;
    }

    dom.diffBranchBadge.textContent = diff.branch || 'detached HEAD';

    if (files.length === 0) {
      dom.diffsBody.innerHTML = '<div class="empty-panel-state">Clean working tree — no uncommitted changes.</div>';
      return;
    }

    if (
      state.selectedDiffPath !== '__all__' &&
      !files.some(function (f) { return f.path === state.selectedDiffPath; })
    ) {
      state.selectedDiffPath = '__all__';
    }

    const isAllMode = state.selectedDiffPath === '__all__';
    const allCollapsed =
      isAllMode &&
      files.length > 1 &&
      files.every(function (f) { return state.collapsedDiffPaths.has(f.path); });

    const toggleAllPillHtml =
      isAllMode && files.length > 1
        ? '<button type="button" class="diff-file-pill diff-action-pill" data-toggle-all-diffs="1">' +
          (allCollapsed ? 'Expand all' : 'Collapse all') +
          '</button>'
        : '';

    const pillsHtml =
      '<button type="button" class="diff-file-pill' + (isAllMode ? ' active' : '') + '" data-diff-path="__all__">' +
      'All files (' + files.length + ')' +
      '</button>' +
      toggleAllPillHtml +
      files
        .map(function (f) {
          const activeCls = state.selectedDiffPath === f.path ? ' active' : '';
          const status = (f.status || 'M').trim();
          const statusCls = 'status-' + status.charAt(0).toUpperCase();
          return (
            '<button type="button" class="diff-file-pill' + activeCls + '" data-diff-path="' + escapeHtml(f.path) + '" title="' + escapeHtml(f.path) + '">' +
            '<span class="diff-status-tag ' + escapeHtml(statusCls) + '">' + escapeHtml(status) + '</span>' +
            '<span>' + escapeHtml(f.path) + '</span>' +
            '</button>'
          );
        })
        .join('');

    const visibleFiles = isAllMode
      ? files
      : files.filter(function (f) { return f.path === state.selectedDiffPath; });

    const blocksHtml = visibleFiles
      .map(function (f) {
        const isCollapsed = isAllMode && state.collapsedDiffPaths.has(f.path);
        const stats = countDiffStats(f.diff);
        const status = (f.status || 'M').trim();
        const statusCls = 'status-' + status.charAt(0).toUpperCase();
        const statsHtml =
          (stats.adds > 0 ? '<span class="diff-stat-add">+' + stats.adds + '</span>' : '') +
          (stats.dels > 0 ? '<span class="diff-stat-del">-' + stats.dels + '</span>' : '');
        return (
          '<div class="diff-file-block' + (isCollapsed ? ' is-collapsed' : '') + '">' +
          '<button type="button" class="diff-file-header" data-toggle-diff="' + escapeHtml(f.path) + '" aria-expanded="' + (!isCollapsed ? 'true' : 'false') + '">' +
          '<span class="diff-file-title">' +
          '<span class="diff-file-chevron" aria-hidden="true">' + (isCollapsed ? '▸' : '▾') + '</span>' +
          '<span class="diff-file-path" title="' + escapeHtml(f.path) + '">' + escapeHtml(f.path) + '</span>' +
          '</span>' +
          '<span class="diff-file-meta">' +
          statsHtml +
          '<span class="diff-status-tag ' + escapeHtml(statusCls) + '">' + escapeHtml(status) + '</span>' +
          '</span>' +
          '</button>' +
          '<div class="diff-code">' +
          (f.diff ? colorizeUnifiedDiff(f.diff) : '<span class="diff-line diff-line-meta">(No textual diff available)</span>') +
          '</div>' +
          '</div>'
        );
      })
      .join('');

    dom.diffsBody.innerHTML =
      '<div class="diff-files-bar">' + pillsHtml + '</div>' +
      '<div class="diff-viewer-scroll' + (isAllMode ? ' is-all-files' : '') + '">' + blocksHtml + '</div>';

    if (preserveScroll) {
      const nextViewerEl = dom.diffsBody.querySelector('.diff-viewer-scroll');
      const nextBarEl = dom.diffsBody.querySelector('.diff-files-bar');
      if (nextViewerEl) nextViewerEl.scrollTop = prevViewerScrollTop;
      if (nextBarEl) nextBarEl.scrollTop = prevBarScrollTop;
    }
  }

  // ========================
  // Right Pane: Repo Files
  // ========================
  function normalizeTreePayload(data) {
    const raw = Array.isArray(data)
      ? data
      : (data && (data.files || data.entries || data.tree)) || [];

    const flat = [];
    function walk(nodes) {
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (!node) continue;
        flat.push({
          name: node.name || (node.path ? node.path.split('/').pop() : ''),
          path: node.path || node.name || '',
          type: node.type === 'directory' || Array.isArray(node.children) ? 'directory' : 'file',
          size: node.size
        });
        if (Array.isArray(node.children) && node.children.length > 0) {
          walk(node.children);
        }
      }
    }
    walk(raw);
    return flat;
  }

  async function loadFilesTree() {
    dom.filesTree.innerHTML = '<div class="empty-panel-state">Loading repository files...</div>';
    try {
      const res = await apiGet('/room/files');
      if (!res.ok || !res.data) {
        const msg = (res.data && (res.data.error || res.data.message)) || 'Unable to load files (' + res.status + ').';
        dom.filesTree.innerHTML = '<div class="file-error-box">' + escapeHtml(msg) + '</div>';
        return;
      }
      state.filesTreeRaw = normalizeTreePayload(res.data);
      state.filesLoaded = true;
      renderFilesTree();
    } catch {
      dom.filesTree.innerHTML = '<div class="file-error-box">Network error while loading repository files.</div>';
    }
  }

  function renderFilesTree() {
    const entries = state.filesTreeRaw || [];
    if (!entries.length) {
      dom.filesTree.innerHTML = '<div class="empty-panel-state">No files available in workspace.</div>';
      return;
    }

    const filter = state.filesFilter.trim().toLowerCase();
    const list = filter
      ? entries
          .filter(function (entry) {
            return entry.type === 'file' && entry.path.toLowerCase().includes(filter);
          })
          .slice()
          .sort(function (a, b) {
            return a.path.localeCompare(b.path);
          })
      : entries;

    if (!list.length) {
      dom.filesTree.innerHTML = '<div class="empty-panel-state">No files match "' + escapeHtml(state.filesFilter) + '".</div>';
      return;
    }

    const rows = [];
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      const normPath = String(entry.path || '').replace(/\\/g, '/');
      const parts = normPath.split('/').filter(Boolean);
      const depth = filter ? 0 : Math.max(0, parts.length - 1);

      if (!filter && depth > 0) {
        let hiddenByParent = false;
        let prefix = '';
        for (let d = 0; d < parts.length - 1; d += 1) {
          prefix = prefix ? prefix + '/' + parts[d] : parts[d];
          if (state.collapsedDirs.has(prefix)) {
            hiddenByParent = true;
            break;
          }
        }
        if (hiddenByParent) continue;
      }

      const paddingLeft = 8 + depth * 14;
      if (entry.type === 'directory') {
        const isCollapsed = state.collapsedDirs.has(normPath);
        rows.push(
          '<button type="button" class="tree-node-btn" style="padding-left:' + paddingLeft + 'px" data-dir-path="' + escapeHtml(normPath) + '">' +
          '<span>' + (isCollapsed ? '▸' : '▾') + '</span>' +
          '<span class="tree-dir-label">' + escapeHtml(entry.name || parts[parts.length - 1] || normPath) + '/</span>' +
          '</button>'
        );
      } else {
        const activeCls = state.selectedFilePath === entry.path ? ' active' : '';
        const label = filter ? normPath : (entry.name || parts[parts.length - 1] || normPath);
        const sizeLabel = typeof entry.size === 'number' ? formatBytes(entry.size) : '';
        rows.push(
          '<button type="button" class="tree-node-btn' + activeCls + '" style="padding-left:' + paddingLeft + 'px" data-file-path="' + escapeHtml(entry.path) + '" title="' + escapeHtml(entry.path) + '">' +
          '<span>' + escapeHtml(label) + '</span>' +
          (sizeLabel ? '<span class="tree-file-size">' + escapeHtml(sizeLabel) + '</span>' : '') +
          '</button>'
        );
      }
    }

    dom.filesTree.innerHTML = rows.join('');
  }

  async function openRepoFile(filePath) {
    state.selectedFilePath = filePath;
    renderFilesTree();
    dom.filePreview.innerHTML = '<div class="empty-panel-state">Loading ' + escapeHtml(filePath) + '...</div>';

    try {
      const res = await apiGet('/room/file?path=' + encodeURIComponent(filePath));
      if (!res.ok || !res.data || res.data.error) {
        const msg =
          (res.data && (res.data.error || res.data.message)) ||
          (res.status === 403
            ? 'Access blocked: this file is restricted by workspace security rules.'
            : 'Unable to read file (' + res.status + ').');
        dom.filePreview.innerHTML =
          '<div class="file-preview-header">' +
          '<span class="file-preview-path">' + escapeHtml(filePath) + '</span>' +
          '</div>' +
          '<div class="file-error-box">' + escapeHtml(msg) + '</div>';
        return;
      }

      const file = res.data.file || res.data;
      const content = String(file.content || '');
      const lines = content.split(/\r?\n/);
      const lineCount = typeof file.lines === 'number' ? file.lines : lines.length;
      const sizeText = typeof file.size === 'number' ? formatBytes(file.size) : formatBytes(content.length);

      const lineNumsHtml = lines
        .map(function (_line, idx) {
          return '<span>' + (idx + 1) + '</span>';
        })
        .join('');

      dom.filePreview.innerHTML =
        '<div class="file-preview-header">' +
        '<span class="file-preview-path" title="' + escapeHtml(file.path || filePath) + '">' + escapeHtml(file.path || filePath) + '</span>' +
        '<div class="file-preview-badges">' +
        '<span class="file-meta-badge">' + escapeHtml(lineCount + ' lines') + '</span>' +
        (sizeText ? '<span class="file-meta-badge">' + escapeHtml(sizeText) + '</span>' : '') +
        '</div>' +
        '</div>' +
        '<div class="file-code-scroll">' +
        '<div class="file-code-view">' +
        '<div class="file-line-numbers" aria-hidden="true">' + lineNumsHtml + '</div>' +
        '<pre class="file-code-pre"><code>' + escapeHtml(content) + '</code></pre>' +
        '</div>' +
        '</div>';
    } catch {
      dom.filePreview.innerHTML = '<div class="file-error-box">Network error while loading file preview.</div>';
    }
  }

  // ========================
  // Navigation Tabs (Desktop & Mobile)
  // ========================
  function switchContextSubtab(subtab) {
    state.activeSubtab = subtab === 'files' ? 'files' : 'diffs';
    const isDiffs = state.activeSubtab === 'diffs';

    dom.subtabDiffsBtn.classList.toggle('active', isDiffs);
    dom.subtabDiffsBtn.setAttribute('aria-selected', isDiffs ? 'true' : 'false');
    dom.subtabFilesBtn.classList.toggle('active', !isDiffs);
    dom.subtabFilesBtn.setAttribute('aria-selected', !isDiffs ? 'true' : 'false');

    dom.panelDiffs.classList.toggle('hidden', !isDiffs);
    dom.panelDiffs.classList.toggle('active', isDiffs);
    dom.panelFiles.classList.toggle('hidden', isDiffs);
    dom.panelFiles.classList.toggle('active', !isDiffs);

    if (!isDiffs && !state.filesLoaded) {
      loadFilesTree();
    }
  }

  function switchMobileTab(tab) {
    state.activeMobileTab = tab;
    dom.workspaceGrid.setAttribute('data-active-mobile-tab', tab);

    const buttons = dom.mobileTabBar.querySelectorAll('.mobile-tab-btn');
    for (let i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle('active', buttons[i].dataset.mobileTab === tab);
    }

    if (tab === 'diffs') {
      switchContextSubtab('diffs');
    } else if (tab === 'files') {
      switchContextSubtab('files');
    }
  }

  // ========================
  // Event Wiring
  // ========================
  function bindEvents() {
    dom.joinForm.addEventListener('submit', handleJoinSubmit);
    dom.leaveBtn.addEventListener('click', leaveRoom);
    dom.closedRejoinBtn.addEventListener('click', function () {
      dom.closedOverlay.classList.add('hidden');
      showJoinView();
    });

    // Composer mode & sending
    dom.modeChatBtn.addEventListener('click', function () {
      setComposerMode('chat');
    });
    dom.modePromptBtn.addEventListener('click', function () {
      setComposerMode('prompt');
    });
    dom.sendBtn.addEventListener('click', submitComposer);

    if (dom.slashTriggerBtn) {
      dom.slashTriggerBtn.addEventListener('click', function () {
        if (state.role === 'viewer') {
          showToast('Only Can-Edit participants can run AI slash commands.', true);
          return;
        }
        if (state.slashPaletteOpen) {
          closeSlashPalette();
        } else {
          openSlashPalette('', false);
          dom.composerInput.focus();
        }
      });
    }

    if (dom.slashPalette) {
      const catBtns = dom.slashPalette.querySelectorAll('.slash-cat-btn');
      for (let i = 0; i < catBtns.length; i += 1) {
        catBtns[i].addEventListener('click', function (e) {
          const cat = e.currentTarget.dataset.slashCat || 'all';
          state.slashCategory = cat;
          state.slashActiveIndex = 0;
          for (let j = 0; j < catBtns.length; j += 1) {
            catBtns[j].classList.toggle('active', catBtns[j].dataset.slashCat === cat);
          }
          renderSlashPalette();
          dom.composerInput.focus();
        });
      }

      dom.slashPaletteList.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-slash-command]');
        if (!btn) return;
        const cmd = btn.dataset.slashCommand;
        const item = (state.slashCommands || []).find(function (c) { return c.command === cmd; });
        selectSlashCommand(item);
      });
    }

    dom.composerInput.addEventListener('keydown', function (e) {
      if (state.slashPaletteOpen) {
        const visible = getFilteredSlashCommands().slice(0, 60);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (visible.length > 0) {
            state.slashActiveIndex = (state.slashActiveIndex + 1) % visible.length;
            renderSlashPalette();
          }
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (visible.length > 0) {
            state.slashActiveIndex = (state.slashActiveIndex - 1 + visible.length) % visible.length;
            renderSlashPalette();
          }
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
          if (visible.length > 0) {
            e.preventDefault();
            selectSlashCommand(visible[state.slashActiveIndex] || visible[0]);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSlashPalette();
          return;
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitComposer();
      }
    });
    dom.composerInput.addEventListener('input', function () {
      handleTypingActivity();
      if (state.role === 'viewer') return;
      const val = dom.composerInput.value;
      const match = val.match(/^\/([^\s]*)$/);
      if (match) {
        openSlashPalette(match[1], true);
      } else if (state.slashPaletteOpen && state.slashOpenedByTyping) {
        closeSlashPalette();
      }
    });
    dom.composerInput.addEventListener('blur', function () {
      stopTypingImmediately(true);
    });

    dom.composerAttachments.addEventListener('click', function (e) {
      const btn = e.target.closest('[data-remove-att]');
      if (!btn) return;
      const idx = Number(btn.dataset.removeAtt);
      if (!Number.isNaN(idx) && idx >= 0 && idx < state.composerAttachments.length) {
        state.composerAttachments.splice(idx, 1);
        renderComposerAttachments();
      }
    });

    // Attach Context modal
    dom.attachContextBtn.addEventListener('click', openContextModal);
    dom.contextModalClose.addEventListener('click', closeContextModal);
    dom.contextModalDone.addEventListener('click', closeContextModal);
    dom.contextModal.addEventListener('click', function (e) {
      if (e.target === dom.contextModal) closeContextModal();
    });

    const modalTabs = dom.contextModal.querySelectorAll('.modal-tab');
    for (let i = 0; i < modalTabs.length; i += 1) {
      modalTabs[i].addEventListener('click', function (e) {
        const nextTab = e.currentTarget.dataset.ctxTab;
        state.activeContextTab = nextTab;
        for (let j = 0; j < modalTabs.length; j += 1) {
          modalTabs[j].classList.toggle('active', modalTabs[j].dataset.ctxTab === nextTab);
        }
        renderContextModalList();
      });
    }

    dom.contextSearchInput.addEventListener('input', function () {
      state.contextSearch = dom.contextSearchInput.value;
      renderContextModalList();
    });

    dom.contextModalList.addEventListener('click', function (e) {
      const card = e.target.closest('[data-ctx-source]');
      if (!card) return;
      toggleContextAttachment(card.dataset.ctxSource, card.dataset.ctxId);
    });

    // Subtabs & Mobile Tabs
    dom.subtabDiffsBtn.addEventListener('click', function () {
      switchContextSubtab('diffs');
    });
    dom.subtabFilesBtn.addEventListener('click', function () {
      switchContextSubtab('files');
    });

    const mobileBtns = dom.mobileTabBar.querySelectorAll('.mobile-tab-btn');
    for (let i = 0; i < mobileBtns.length; i += 1) {
      mobileBtns[i].addEventListener('click', function (e) {
        switchMobileTab(e.currentTarget.dataset.mobileTab);
      });
    }

    // Diffs file filter & collapse delegation
    dom.diffsBody.addEventListener('click', function (e) {
      const toggleAllBtn = e.target.closest('[data-toggle-all-diffs]');
      if (toggleAllBtn) {
        const files = (state.diffSummary && Array.isArray(state.diffSummary.files))
          ? state.diffSummary.files
          : [];
        const allCollapsed =
          files.length > 0 &&
          files.every(function (f) { return state.collapsedDiffPaths.has(f.path); });
        if (allCollapsed) {
          state.collapsedDiffPaths.clear();
        } else {
          for (let i = 0; i < files.length; i += 1) {
            state.collapsedDiffPaths.add(files[i].path);
          }
        }
        renderDiffs({ preserveScroll: false });
        return;
      }

      const toggleBtn = e.target.closest('[data-toggle-diff]');
      if (toggleBtn) {
        const filePath = toggleBtn.dataset.toggleDiff;
        if (state.collapsedDiffPaths.has(filePath)) {
          state.collapsedDiffPaths.delete(filePath);
        } else {
          state.collapsedDiffPaths.add(filePath);
        }
        renderDiffs({ preserveScroll: true });
        return;
      }

      const pill = e.target.closest('[data-diff-path]');
      if (!pill) return;
      state.selectedDiffPath = pill.dataset.diffPath;
      renderDiffs();
    });

    // Files tree filter & clicks
    dom.filesFilterInput.addEventListener('input', function () {
      state.filesFilter = dom.filesFilterInput.value;
      renderFilesTree();
    });
    dom.filesRefreshBtn.addEventListener('click', loadFilesTree);
    dom.filesTree.addEventListener('click', function (e) {
      const dirBtn = e.target.closest('[data-dir-path]');
      if (dirBtn) {
        const dirPath = dirBtn.dataset.dirPath;
        if (state.collapsedDirs.has(dirPath)) {
          state.collapsedDirs.delete(dirPath);
        } else {
          state.collapsedDirs.add(dirPath);
        }
        renderFilesTree();
        return;
      }
      const fileBtn = e.target.closest('[data-file-path]');
      if (fileBtn) {
        openRepoFile(fileBtn.dataset.filePath);
      }
    });

    // Escape closes context modal or slash palette; outside click closes slash palette
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!dom.contextModal.classList.contains('hidden')) {
          closeContextModal();
        } else if (state.slashPaletteOpen) {
          closeSlashPalette();
        }
      }
    });

    document.addEventListener('click', function (e) {
      if (!state.slashPaletteOpen) return;
      if (
        (dom.slashPalette && dom.slashPalette.contains(e.target)) ||
        (dom.slashTriggerBtn && dom.slashTriggerBtn.contains(e.target)) ||
        (dom.composerInput && dom.composerInput.contains(e.target))
      ) {
        return;
      }
      closeSlashPalette();
    });
  }

  // Initialize when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
