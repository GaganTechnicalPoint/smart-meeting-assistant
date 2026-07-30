let liveClockInterval = null;
let activeMeetingStartTime = null;

function escapeHTML(str) {
  return String(str || '').replace(/[&<>"']/g, match => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[match]);
}

function bootstrapPopup() {
  initPopup();
  // Live Timer
  if (!liveClockInterval) {
    liveClockInterval = setInterval(() => {
      if (activeMeetingStartTime) {
         try {
           const secs = Math.floor((Date.now() - activeMeetingStartTime) / 1000);
           const m = Math.floor(secs / 60);
           const s = secs % 60;
           const fmt = `${m}:${s.toString().padStart(2, '0')}`;
           const durationEl = document.getElementById('duration-display');
           if (durationEl) {
             durationEl.textContent = fmt;
             durationEl.classList.remove('hidden');
           }
         } catch(e) {}
      }
    }, 1000);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapPopup);
} else {
  bootstrapPopup();
}

const baseLogger = globalThis.SMA?.logger;
const log = function(...args) {
  if (baseLogger?.info) baseLogger.info(...args);
  else console.log(...args);
};
log.error = function(...args) {
  if (baseLogger?.error) baseLogger.error(...args);
  else console.error(...args);
};
log.warn = function(...args) {
  if (baseLogger?.warn) baseLogger.warn(...args);
  else console.warn(...args);
};
const msg = globalThis.SMA?.messaging;
let participantsExpanded = false;

async function fetchParticipants() {
  try {
    const tab = msg ? await msg.getActiveTab() : (await chrome.tabs.query({ active: true, currentWindow: true }))?.[0];
    if (!tab?.id) return;

    const url = tab.url || '';
    if (msg?.isSupportedMeetingUrl && !msg.isSupportedMeetingUrl(url)) {
      log.warn('Open a Meet/Zoom/Teams tab first.');
      return;
    }

    const payloadFiles = msg?.getScriptsForUrl ? msg.getScriptsForUrl(url) : ['shared/logger.js', 'content.js'];
    await (msg?.ensureContentScript ? msg.ensureContentScript(tab.id, payloadFiles) : Promise.resolve());

    const res = msg?.sendTabMessage
      ? await msg.sendTabMessage(tab.id, { type: 'GET_PARTICIPANTS' }, { timeoutMs: 1500, retries: 3 })
      : await new Promise((resolve) => chrome.tabs.sendMessage(tab.id, { type: 'GET_PARTICIPANTS' }, resolve));

    if (!res || !res.participants) {
      log.warn('No participants found');
      return;
    }

    const list = (res.participants || []).map((p) => ({
      name:     p.name,
      email:    p.email   || null,
      isHost:   p.isHost  || false,
      isSelf:   p.isSelf  || false,
      platform: p.platform,
      ...(p.audioMuted !== undefined ? { audioMuted: p.audioMuted } : {}),
      ...(p.videoOff   !== undefined ? { videoOff:   p.videoOff   } : {}),
    }));

    const patch = { participants: list };
    if (res.selfName) patch.profileName = res.selfName;

    await chrome.storage.local.set(patch);
    renderParticipants(list);
  } catch (e) {
    log.error('Participants fetch failed:', e?.message || e);
  }
}
async function renderParticipants(listOverride) {
  const container = document.getElementById('participants-grid');
  if (!container) return;

  const countEl   = document.getElementById('participants-count');
  const toggleBtn = document.getElementById('toggle-participants-btn');

  const data = listOverride
    ? { participants: listOverride, profileName: (await chrome.storage.local.get(['profileName'])).profileName }
    : await chrome.storage.local.get(['participants', 'profileName']);

  // Load email directory and sender email from Options
  const syncData = await chrome.storage.sync.get(['emailDirectory', 'emailConfig']);
  const emailDir = syncData.emailDirectory || {};
  const senderEmail = syncData.emailConfig?.senderEmail || null;

  // Helper: resolve email from participant object OR directory lookup OR self-email
  function resolveEmail(p) {
    if (p.name === data.profileName && senderEmail) return senderEmail; // My configured email
    if (p.email) return p.email; // From Google Meet scraper
    const key = (p.name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    return emailDir[key] || null; // From CSV fallback
  }

  const participants = data.participants || [];
  if (countEl) countEl.textContent = String(participants.length || 0);

  if (!participants.length) {
    container.innerHTML = `<p class="muted-text">No participants yet. Click ↻ Refresh on a meeting tab.</p>`;
    if (toggleBtn) toggleBtn.classList.add('hidden');
    renderParticipantEmailList([], emailDir);
    return;
  }

  const limit = 5;
  const shouldCollapse = participants.length > limit;
  const shown = shouldCollapse && !participantsExpanded ? participants.slice(0, limit) : participants;

  if (toggleBtn) {
    toggleBtn.classList.toggle('hidden', !shouldCollapse);
    toggleBtn.textContent = participantsExpanded ? 'Show less' : 'Show all';
  }

  container.innerHTML = shown.map((p, i) => {
    const email = resolveEmail(p);
    const isHost = p.isHost === true;
    const isSelf = p.isSelf === true;
    const displayName = (p.name || 'Unknown').replace(/\s*\(Host\)\s*$/i, '');
    const badges = [
      isHost ? '<span class="badge badge-host">👑 Host</span>' : '',
      isSelf ? '<span class="badge badge-you">You</span>' : ''
    ].filter(Boolean).join(' ');
    return `
      <div class="participant-card ${isHost ? 'host-card' : ''}">
        <div class="participant-info">
          <span class="participant-avatar" ${isHost ? 'style="background:linear-gradient(135deg,#f59e0b,#ef4444);"' : ''}>${escapeHTML((displayName || '?')[0].toUpperCase())}</span>
          <div class="participant-details">
            <span class="participant-name">${escapeHTML(displayName)} ${badges}</span>
            <span class="participant-email-tag ${email ? 'has-email' : 'no-email'}">
              ${email ? '📧 ' + escapeHTML(email) : '❌ No email — add in Options'}
            </span>
          </div>
        </div>
        <button class="participant-remove" data-remove-index="${i}" title="Remove">&#x2715;</button>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-remove-index]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-remove-index'));
      removeParticipant(idx);
    });
  });

  // Also populate the Follow-up Emails panel
  renderParticipantEmailList(participants, resolveEmail);
}

// Populate the Follow-up Email recipients list (Insights tab)
function renderParticipantEmailList(participants, resolveEmail) {
  const el = document.getElementById('participants-email-list');
  if (!el) return;

  if (!participants.length) {
    el.innerHTML = '<p class="muted-text small">No participants found. Click ↻ Refresh.</p>';
    return;
  }

  el.innerHTML = participants.map(p => {
    const email = resolveEmail(p);
    return `
      <div class="email-row">
        <span class="email-name-dot" style="background:${stringToColor(p.name)};"></span>
        <span class="email-participant-name">${escapeHTML(p.name || 'Unknown')}</span>
        <span class="email-addr-tag ${email ? '' : 'missing'}">
          ${escapeHTML(email || 'No email')}
        </span>
      </div>
    `;
  }).join('');
}

// Deterministic color from name (for avatar dots)
function stringToColor(str) {
  let hash = 0;
  for (let i = 0; i < (str || '').length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
  return `hsl(${Math.abs(hash) % 360}, 60%, 55%)`;
}
async function removeParticipant(index) {
  const data = await chrome.storage.local.get(['participants']);
  const list = data.participants || [];

  list.splice(index, 1);

  await chrome.storage.local.set({ participants: list });
  renderParticipants(list);
}
async function startTabAudioCapture() {
  try {
    chrome.tabCapture.capture(
      { audio: true, video: false },
      (stream) => {
        if (!stream) {
          console.error('Capture failed');
          return;
        }

        const recorder = new MediaRecorder(stream);

        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) {
            chrome.runtime.sendMessage({
              type: 'AUDIO_CHUNK',
              blob: e.data
            });
          }
        };

        recorder.start(1000);

        console.log('✅ Tab audio capture started');
      }
    );
  } catch (e) {
    console.error(e);
  }
}


function initPopup() {
  console.log('[SMA Popup] Loaded');

  document.getElementById('fetch-participants-btn')?.addEventListener('click', fetchParticipants);
  
  // ── Auto-Refresh UI Roster ──
  setInterval(fetchParticipants, 10000);

  document.getElementById('toggle-participants-btn')?.addEventListener('click', () => {
    participantsExpanded = !participantsExpanded;
    renderParticipants();
  });
  document.getElementById('save-participants-btn')?.addEventListener('click', async () => {
    const { participants, participantSnapshots } = await chrome.storage.local.get(['participants', 'participantSnapshots']);
    const list = (participants || []).map((p) => p.name).filter(Boolean);

    const snap = {
      id: `participants_${Date.now()}`,
      timestamp: Date.now(),
      date: new Date().toLocaleString(),
      participants: list
    };

    const snaps = participantSnapshots || [];
    snaps.unshift(snap);
    await chrome.storage.local.set({ participantSnapshots: snaps.slice(0, 50) });

    showToast(`Saved participants: ${snap.date}`, 'success');
  });
  renderParticipants();
  // ─── SAFE GET ───
  const $ = (id) => document.getElementById(id);

  // ─── TAB SWITCHING ───
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ─── START / STOP ───
  $('start-btn')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'START_CAPTURE' });
    $('summary-text').textContent = '🎤 Listening to meeting audio...';
    toggleRecordingUI(true);
  });

  $('stop-btn')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' });
    toggleRecordingUI(false);
  });

  // ─── BUTTONS ───
  $('options-btn')?.addEventListener('click', () => chrome.runtime.openOptionsPage());

  $('dashboard-btn')?.addEventListener('click', () => {
    const dashboardUrl = chrome.runtime.getURL('dashboard.html');
    chrome.tabs.create({ url: dashboardUrl });
  });

  $('clear-btn')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'CLEAR_DATA' });
    activeMeetingStartTime = null;
    const durationEl = document.getElementById('duration-display');
    if (durationEl) {
      durationEl.textContent = '0:00';
      durationEl.classList.add('hidden');
    }
  });

  $('end-meeting-btn')?.addEventListener('click', endMeeting);

  $('send-followup-btn')?.addEventListener('click', sendFollowup);

  $('clear-history-btn')?.addEventListener('click', clearHistory);

  // ─── COPY BUTTONS ───
  document.querySelectorAll('.copy-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', () => copyToClipboard(btn.dataset.target));
  });

  // ─── CHAT ───
  const chatInput = $('chat-input');
  if (chatInput) {
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChat();
      }
    });
    chatInput.addEventListener('input', () => {
      chatInput.style.height = 'auto';
      chatInput.style.height = Math.min(chatInput.scrollHeight, 100) + 'px';
    });
  }

  $('chat-send-btn')?.addEventListener('click', sendChat);

  // ─── LOAD INITIAL ───
  loadData();

  // ─── LIVE UPDATE ───
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.meetingData) {
      loadData({ meetingData: changes.meetingData.newValue });
    }
  });
}

// ─────────────────────────────
// TAB SWITCH
// ─────────────────────────────
function switchTab(tab) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(c => {
    c.classList.remove('active');
    c.classList.add('hidden');
  });

  document.querySelector(`[data-tab="${tab}"]`)?.classList.add('active');

  const activeTab = document.getElementById(`tab-${tab}`);
  if (activeTab) {
    activeTab.classList.remove('hidden');
    activeTab.classList.add('active');
  }
}

// ─────────────────────────────
// LOAD DATA (SAFE + FULL)
// ─────────────────────────────
async function loadData(dataOverride) {
  const $ = (id) => document.getElementById(id);

  const data = dataOverride || await chrome.storage.local.get(['meetingData']);
  const meetingData = data.meetingData || {};

  $('platform-badge').textContent = meetingData.platform || 'Detecting…';

  $('summary-text').textContent =
    meetingData.summary || 'Click "Start Listening" to begin';

  $('status').textContent =
    `Last update: ${meetingData.lastUpdate || 'Never'}`;

  // ─── LLM STATUS ───
  const llmStatus = $('llm-status');
  if (llmStatus) {
    const apiOk = (meetingData.llmStatus || 'unknown') === 'llm';
    llmStatus.className = `llm-bar llm-${apiOk ? 'llm' : 'offline'}`;
  }

  if ($('llm-label')) {
    const apiText = (meetingData.llmStatus || 'unknown') === 'llm' ? 'System Active' : 'System Offline';
    const sttRaw = meetingData.sttStatus;
    const sttText = sttRaw === 'online' ? 'Listening' : 'Idle';
    $('llm-label').textContent = `${apiText} • ${sttText}`;
  }

  // ─── BACKGROUND STATIC TIME TICKER (Replaced by Live Clock) ───
  if (meetingData.startTime) {
     activeMeetingStartTime = meetingData.startTime;
  } else {
     activeMeetingStartTime = null;
     if ($('duration-display')) {
        $('duration-display').textContent = '0:00';
        $('duration-display').classList.add('hidden');
     }
  }

  // ─── TASKS ───
  renderTasks(meetingData.rawTasks || []);
  renderDecisions(meetingData.decisions || []);
  renderNextSteps(meetingData.nextSteps || []);

  // ─── TOPICS ───
  renderChips(meetingData.keyTopics || []);

  // ─── HEALTH ───
  const mins = meetingData.durationMinutes ?? 0;
  if ($('health-duration')) $('health-duration').textContent = `${mins}m`;
  if ($('health-transcript')) $('health-transcript').textContent = String(meetingData.transcriptLength || 0);
  if ($('health-tasks')) $('health-tasks').textContent = String((meetingData.rawTasks || []).length || 0);
  if ($('health-decisions')) $('health-decisions').textContent = String((meetingData.decisions || []).length || 0);
  if ($('health-sentiment')) {
    const s = String(meetingData.sentiment || 'neutral').toLowerCase();
    const emoji =
      s.includes('positive') ? '🙂' :
      s.includes('negative') ? '🙁' :
      s.includes('happy') ? '🙂' :
      s.includes('sad') ? '🙁' :
      s.includes('angry') ? '😠' :
      '😐';
    $('health-sentiment').textContent = emoji;
  }

  // ─── CHAT ───
  renderChatHistory(meetingData.chatHistory || []);

  // ─── HISTORY ───
  loadHistory();
}

// ─────────────────────────────
// RECORDING UI
// ─────────────────────────────
function toggleRecordingUI(active) {
  const rec = document.getElementById('rec-indicator');
  if (rec) rec.classList.toggle('hidden', !active);
  document.getElementById('tab-live')?.classList.toggle('recording', active);
}

// ─────────────────────────────
// TASKS
// ─────────────────────────────
function renderTasks(tasks) {
  const cont = document.getElementById('tasks-container');
  if (!cont) return;

  if (!tasks.length) {
    cont.innerHTML = `
      <div style="opacity: 0.3; text-align: center; padding: 20px 0;">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 8px;">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><line x1="9" y1="9" x2="15" y2="9"></line><line x1="9" y1="15" x2="15" y2="15"></line>
        </svg>
        <p class="muted-text small">Waiting for actionable tasks...</p>
      </div>`;
    return;
  }

  const normalize = (s) => String(s || '').trim().toLowerCase();

  cont.innerHTML = tasks.map((task, i) => `
    <div class="task-card">
      <div class="task-header">
        <span class="task-num">#${i + 1}</span>
        <span class="task-assignee" data-assignee="${escapeHTML(task.assigned_to || '')}">${escapeHTML(task.assigned_to || '?')}</span>
      </div>
      <div class="task-body">${escapeHTML(task.task)}</div>
    </div>
  `).join('');

  // Post-process assignee labels to map generic "user"/"assistant" to real names.
  chrome.storage.local.get(['profileName', 'participants']).then((data) => {
    const me = (data.profileName || '').trim();
    const participantNames = (data.participants || []).map((p) => p.name).filter(Boolean);

    cont.querySelectorAll('[data-assignee]').forEach((el) => {
      const raw = el.getAttribute('data-assignee') || '';
      const a = normalize(raw);

      if (!a) return;

      if (a === 'assistant' || a === 'ai') {
        el.textContent = 'Assistant';
        return;
      }

      if (a === 'user' || a === 'me' || a === 'you') {
        el.textContent = me || 'You';
        return;
      }

      // If it matches a participant (case-insensitive), use canonical participant casing.
      const match = participantNames.find((n) => normalize(n) === a);
      if (match) el.textContent = match;
    });
  });
}

// ─────────────────────────────
// DECISIONS
// ─────────────────────────────
function renderDecisions(decisions) {
  const cont = document.getElementById('decisions-list');
  if (!cont) return;

  if (!decisions || !decisions.length) {
    cont.innerHTML = '<li class="empty">No decisions logged yet</li>';
    return;
  }

  cont.innerHTML = decisions.map(d => `
    <li class="decision-item">
      <span class="decision-bullet">🎯</span>
      <span class="decision-text">${escapeHTML(d)}</span>
    </li>
  `).join('');
}

// ─────────────────────────────
// NEXT STEPS
// ─────────────────────────────
function renderNextSteps(steps) {
  const cont = document.getElementById('nextsteps-list');
  if (!cont) return;

  if (!steps || !steps.length) {
    cont.innerHTML = '<li class="empty">No next steps yet</li>';
    return;
  }

  cont.innerHTML = steps.map(s => `
    <li class="nextstep-item">
      <span class="nextstep-bullet">🚀</span>
      <span class="nextstep-text">${escapeHTML(s)}</span>
    </li>
  `).join('');
}

// ─────────────────────────────
// CHIPS
// ─────────────────────────────
function renderChips(items) {
  const cont = document.getElementById('topics-chips');
  if (!cont) return;

  // Some models return topics as a single concatenated string; split safely.
  const normalized = [];
  for (const item of (items || [])) {
    const s = String(item || '').trim();
    if (!s) continue;
    // Split only if it looks like multiple words jammed together with no delimiters.
    // Prefer splitting on commas / newlines / bullets first.
    const parts = s
      .split(/[\n,•]+/g)
      .map((p) => p.trim())
      .filter(Boolean);
    normalized.push(...(parts.length ? parts : [s]));
  }

  cont.innerHTML = normalized.map((i) => `<span class="chip">${escapeHTML(i)}</span>`).join('');
}

// ─────────────────────────────
// CHAT
// ─────────────────────────────
async function sendChat() {
  const input   = document.getElementById('chat-input');
  const cont    = document.getElementById('chat-messages');
  const sendBtn = document.getElementById('chat-send-btn');

  const query = (input?.value || '').trim();
  if (!query) return;

  input.value = '';

  // Show user message
  cont.innerHTML += `
    <div class="chat-bubble-wrapper user">
      <div class="chat-sender-label">You</div>
      <div class="chat-message user">${escapeHTML(query)}</div>
    </div>`;
  cont.scrollTop = cont.scrollHeight;

  // Reset input heights
  input.style.height = 'auto';

  // Disable button + show typing indicator
  if (sendBtn) { sendBtn.disabled = true; sendBtn.innerHTML = '⋯'; }
  const typingId = `typing_${Date.now()}`;
  cont.innerHTML += `
    <div class="chat-bubble-wrapper ai typing-wrapper" id="${typingId}">
      <div class="chat-sender-label">AI Assistant</div>
      <div class="chat-message ai">
        <div class="typing-dots"><span></span><span></span><span></span></div>
      </div>
    </div>`;
  cont.scrollTop = cont.scrollHeight;

  chrome.runtime.sendMessage(
    { type: 'CHAT_QUERY', query },
    (response) => {
      // Remove typing indicator
      document.getElementById(typingId)?.remove();

      const reply = response?.aiResponse || '❌ No response from AI. Is the backend running?';
      cont.innerHTML += `
        <div class="chat-bubble-wrapper ai">
          <div class="chat-sender-label">AI Assistant</div>
          <div class="chat-message ai">
            ${escapeHTML(reply)}
            <button class="copy-msg-btn" onclick="navigator.clipboard.writeText(this.parentElement.innerText)" title="Copy">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
            </button>
          </div>
        </div>`;
      cont.scrollTop = cont.scrollHeight;

      if (sendBtn) { 
        sendBtn.disabled = false; 
        sendBtn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>`;
      }
    }
  );
}

// ─────────────────────────────
// CHAT HISTORY
// ─────────────────────────────
function renderChatHistory(history) {
  const cont = document.getElementById('chat-messages');
  if (!cont) return;

  if (!history || !history.length) {
    if (cont.innerHTML.trim() === '') {
       cont.innerHTML = `
         <div style="opacity: 0.3; text-align: center; padding: 20px 0;">
           <p class="muted-text small">Feel free to ask questions about the meeting.</p>
         </div>`;
    }
    return;
  }

  // Clear exact empty state before rendering bulk
  if (cont.innerHTML.includes('Feel free to ask')) {
    cont.innerHTML = '';
  }

  cont.innerHTML = history.map(msg => {
    const isUser = msg.role === 'user';
    const label = isUser ? 'You' : 'AI Assistant';
    const copyHtml = !isUser ? `
      <button class="copy-msg-btn" onclick="navigator.clipboard.writeText(this.parentElement.innerText)" title="Copy">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
      </button>` : '';

    return `
      <div class="chat-bubble-wrapper ${msg.role}">
        <div class="chat-sender-label">${label}</div>
        <div class="chat-message ${msg.role}">${escapeHTML(msg.content)} ${copyHtml}</div>
      </div>
    `;
  }).join('');

  cont.scrollTop = cont.scrollHeight;
}

// ─────────────────────────────
// HISTORY
// ─────────────────────────────
async function loadHistory() {
  const data = await chrome.storage.local.get(['meetings']);
  const meetings = Object.values(data.meetings || {});
  const cont = document.getElementById('meetings-list');

  if (!cont) return;

  if (!meetings.length) {
    cont.innerHTML = `
      <div style="opacity: 0.3; text-align: center; padding: 20px 0;">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 8px;">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
        </svg>
        <p class="muted-text small">Archive is empty.</p>
      </div>`;
    return;
  }

  cont.innerHTML = meetings.map(m => `
    <div class="history-card" style="position:relative; overflow:hidden;">
      <div style="position:absolute; top:0; left:0; width:4px; height:100%; background:linear-gradient(to bottom, #f59e0b, #ec4899);"></div>
      <div class="history-header">
        <span class="badge badge-host" style="margin-left:0;">${escapeHTML(m.platform || 'Meeting')}</span>
        <span class="history-date">${new Date(m.startTime).toLocaleString()}</span>
      </div>
      <div style="font-size:12px; color:#9ca3af; margin-bottom:8px;">
        ⏱ ${m.durationMinutes || 0}m  •  ✅ ${m.rawTasks?.length || 0} tasks  •  💬 ${m.transcriptLength || 0} chunks
      </div>
      <div class="history-summary" style="max-height:80px; overflow-y:auto; padding-right:5px; border-top:1px solid #333; padding-top:8px;">
        ${escapeHTML(m.summary || '') || '<i>No summary captured.</i>'}
      </div>
    </div>
  `).join('');
}

// ─────────────────────────────
// ACTIONS
// ─────────────────────────────
async function endMeeting() {
  await chrome.runtime.sendMessage({ type: 'END_MEETING' });
  activeMeetingStartTime = null;
  const durationEl = document.getElementById('duration-display');
  if (durationEl) {
    durationEl.textContent = '0:00';
    durationEl.classList.add('hidden');
  }
  toggleRecordingUI(false);
}

async function sendFollowup() {
  showToast('Sending follow-up…', 'info');

  chrome.runtime.sendMessage({ type: 'SEND_FOLLOWUP_NOW' }, (res) => {
    const err = chrome.runtime.lastError;
    if (err) {
      showToast(`❌ ${err.message}`, 'error');
      return;
    }

    if (!res?.ok) {
      showToast(`❌ ${res?.error || 'Failed to send follow-up'}`, 'error');
      return;
    }

    if (res.preview) {
      showToast('✅ Preview generated (SMTP not configured).', 'success');
      return;
    }

    showToast(`✅ Sent to: ${(res.sent || []).join(', ') || 'recipients'}`, 'success');
  });
}

async function clearHistory() {
  await chrome.storage.local.remove('meetings');
  loadHistory();
}

// ─────────────────────────────
// COPY
// ─────────────────────────────
async function copyToClipboard(target) {
  const data = await chrome.storage.local.get(['meetingData']);
  const md = data.meetingData || {};
  let text = '';

  if (target === 'actions') {
    const parts = [];

    const tasks = md.rawTasks || [];
    if (tasks.length) {
      parts.push('── Action Items ──');
      parts.push(...tasks.map(t => `• ${t.task} → ${t.assigned_to || 'TBD'}`));
    }

    const decisions = md.decisions || [];
    if (decisions.length) {
      parts.push('\n── Decisions Made ──');
      parts.push(...decisions.map(d => `🎯 ${d}`));
    }

    const steps = md.nextSteps || [];
    if (steps.length) {
      parts.push('\n── Next Steps ──');
      parts.push(...steps.map(s => `🚀 ${s}`));
    }

    text = parts.join('\n');
  }

  if (text) {
    await navigator.clipboard.writeText(text);
    showToast('Copied to clipboard!', 'success');
  } else {
    showToast('Nothing to copy yet.', 'info');
  }
}

// ─────────────────────────────
// UTIL
// ─────────────────────────────
function formatTime(mins) {
  const m = Math.floor(mins);
  const s = 0;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ─────────────────────────────
// TOAST NOTIFICATIONS
// ─────────────────────────────
function showToast(message, type = 'success') {
  const existing = document.querySelector('.toast-notification');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = `toast-notification toast-${type}`;
  toast.textContent = message;
  
  Object.assign(toast.style, {
    position: 'fixed', bottom: '20px', left: '50%', transform: 'translateX(-50%) translateY(50px)',
    background: type === 'error' ? 'rgba(239, 68, 68, 0.9)' : 'rgba(79, 195, 247, 0.9)',
    color: type === 'error' ? '#fff' : '#040404',
    padding: '8px 16px', borderRadius: '8px', fontSize: '13px', fontWeight: '600',
    boxShadow: '0 4px 12px rgba(0,0,0,0.3)', backdropFilter: 'blur(10px)',
    opacity: '0', transition: 'all 0.4s cubic-bezier(0.25, 1, 0.5, 1)', zIndex: '9999'
  });

  document.body.appendChild(toast);

  // Trigger animation frame
  requestAnimationFrame(() => {
    toast.style.transform = 'translateX(-50%) translateY(0)';
    toast.style.opacity = '1';
  });

  setTimeout(() => {
    toast.style.transform = 'translateX(-50%) translateY(50px)';
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 400);
  }, 3000);
}