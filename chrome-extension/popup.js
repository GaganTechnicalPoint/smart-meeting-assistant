let activeMeetingStartTime = null;
let liveClockInterval = null;

document.addEventListener('DOMContentLoaded', () => {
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
});

const log = (globalThis.SMA?.logger) || console;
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

    await (msg?.ensureContentScript ? msg.ensureContentScript(tab.id, ['shared/logger.js', 'content.js']) : Promise.resolve());

    const res = msg?.sendTabMessage
      ? await msg.sendTabMessage(tab.id, { type: 'GET_PARTICIPANTS' }, { timeoutMs: 1500, retries: 3 })
      : await new Promise((resolve) => chrome.tabs.sendMessage(tab.id, { type: 'GET_PARTICIPANTS' }, resolve));

    if (!res || !res.participants) {
      log.warn('No participants found');
      return;
    }

    const unique = [...new Set(res.participants)];
    const emails = res.emails || {};
    const list = unique.map((name) => ({ name, email: emails[name] || null }));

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
    const isHost = (p.name || '').includes('(Host)');
    const isSelf = p.name === data.profileName;
    const displayName = (p.name || 'Unknown').replace(/\s*\(Host\)\s*$/i, '');
    const badges = [
      isHost ? '<span class="badge badge-host">👑 Host</span>' : '',
      isSelf ? '<span class="badge badge-you">You</span>' : ''
    ].filter(Boolean).join(' ');
    return `
      <div class="participant-card ${isHost ? 'host-card' : ''}">
        <div class="participant-info">
          <span class="participant-avatar" ${isHost ? 'style="background:linear-gradient(135deg,#f59e0b,#ef4444);"' : ''}>${(displayName || '?')[0].toUpperCase()}</span>
          <div class="participant-details">
            <span class="participant-name">${displayName} ${badges}</span>
            <span class="participant-email-tag ${email ? 'has-email' : 'no-email'}">
              ${email ? '📧 ' + email : '❌ No email — add in Options'}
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
        <span class="email-participant-name">${p.name || 'Unknown'}</span>
        <span class="email-addr-tag ${email ? '' : 'missing'}">
          ${email || 'No email'}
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

    const statusEl = document.getElementById('status');
    if (statusEl) statusEl.textContent = `Saved participants: ${snap.date}`;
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

  $('clear-btn')?.addEventListener('click', () =>
    chrome.runtime.sendMessage({ type: 'CLEAR_DATA' })
  );

  $('end-meeting-btn')?.addEventListener('click', endMeeting);

  $('send-followup-btn')?.addEventListener('click', sendFollowup);

  $('clear-history-btn')?.addEventListener('click', clearHistory);

  // ─── COPY BUTTONS ───
  document.querySelectorAll('.copy-btn[data-target]').forEach(btn => {
    btn.addEventListener('click', () => copyToClipboard(btn.dataset.target));
  });

  // ─── CHAT ───
  $('chat-input')?.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') sendChat();
  });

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
    const model = meetingData.llmModel || 'unknown';
    const apiText = (meetingData.llmStatus || 'unknown') === 'llm' ? 'API: online' : 'API: offline';
    const sttRaw = meetingData.sttStatus;
    const sttText =
      sttRaw === 'online' ? 'STT: online' :
      sttRaw === 'offline' ? 'STT: offline' :
      'STT: idle';
    $('llm-label').textContent = `AI: ${model} • ${apiText} • ${sttText}`;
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
}

// ─────────────────────────────
// TASKS
// ─────────────────────────────
function renderTasks(tasks) {
  const cont = document.getElementById('tasks-container');
  if (!cont) return;

  if (!tasks.length) {
    cont.innerHTML = '<p class="muted-text">No tasks detected yet.</p>';
    return;
  }

  const normalize = (s) => String(s || '').trim().toLowerCase();

  cont.innerHTML = tasks.map((task, i) => `
    <div class="task-card">
      <div class="task-header">
        <span class="task-num">#${i + 1}</span>
        <span class="task-assignee" data-assignee="${task.assigned_to || ''}">${task.assigned_to || '?'}</span>
      </div>
      <div class="task-body">${task.task}</div>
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

  cont.innerHTML = normalized.map((i) => `<span class="chip">${i}</span>`).join('');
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
  cont.innerHTML += `<div class="chat-message user">${query}</div>`;
  cont.scrollTop = cont.scrollHeight;

  // Disable button + show typing indicator
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '...'; }
  const typingId = `typing_${Date.now()}`;
  cont.innerHTML += `<div class="chat-message ai typing" id="${typingId}">⋯ AI is thinking…</div>`;
  cont.scrollTop = cont.scrollHeight;

  chrome.runtime.sendMessage(
    { type: 'CHAT_QUERY', query },
    (response) => {
      // Remove typing indicator
      document.getElementById(typingId)?.remove();

      const reply = response?.aiResponse || '❌ No response from AI. Is the backend running?';
      cont.innerHTML += `<div class="chat-message ai">${reply}</div>`;
      cont.scrollTop = cont.scrollHeight;

      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Send'; }
    }
  );
}

// ─────────────────────────────
// CHAT HISTORY
// ─────────────────────────────
function renderChatHistory(history) {
  const cont = document.getElementById('chat-messages');
  if (!cont) return;

  cont.innerHTML = history.map(msg =>
    `<div class="chat-message ${msg.role}">${msg.content}</div>`
  ).join('');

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
    cont.innerHTML = '<p class="muted-text">No archived meetings yet.</p>';
    return;
  }

  cont.innerHTML = meetings.map(m => `
    <div class="history-card" style="position:relative; overflow:hidden;">
      <div style="position:absolute; top:0; left:0; width:4px; height:100%; background:linear-gradient(to bottom, #f59e0b, #ec4899);"></div>
      <div class="history-header">
        <span class="badge badge-host" style="margin-left:0;">${m.platform || 'Meeting'}</span>
        <span class="history-date">${new Date(m.startTime).toLocaleString()}</span>
      </div>
      <div style="font-size:12px; color:#9ca3af; margin-bottom:8px;">
        ⏱ ${m.durationMinutes || 0}m  •  ✅ ${m.rawTasks?.length || 0} tasks  •  💬 ${m.transcriptLength || 0} chunks
      </div>
      <div class="history-summary" style="max-height:80px; overflow-y:auto; padding-right:5px; border-top:1px solid #333; padding-top:8px;">
        ${m.summary || '<i>No summary captured.</i>'}
      </div>
    </div>
  `).join('');
}

// ─────────────────────────────
// ACTIONS
// ─────────────────────────────
async function endMeeting() {
  await chrome.runtime.sendMessage({ type: 'END_MEETING' });
}

async function sendFollowup() {
  const statusEl = document.getElementById('followup-status');
  if (statusEl) statusEl.textContent = 'Sending follow-up…';

  chrome.runtime.sendMessage({ type: 'SEND_FOLLOWUP_NOW' }, (res) => {
    const err = chrome.runtime.lastError;
    if (err) {
      if (statusEl) statusEl.textContent = `❌ ${err.message}`;
      return;
    }

    if (!res?.ok) {
      if (statusEl) statusEl.textContent = `❌ ${res?.error || 'Failed to send follow-up'}`;
      return;
    }

    if (res.preview) {
      if (statusEl) statusEl.textContent = '✅ Preview generated (SMTP not configured).';
      return;
    }

    if (statusEl) statusEl.textContent = `✅ Sent to: ${(res.sent || []).join(', ') || 'recipients'}`;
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
  let text = '';

  if (target === 'actions') {
    text = (data.meetingData?.rawTasks || [])
      .map(t => `• ${t.task} → ${t.assigned_to || 'TBD'}`)
      .join('\n');
  }

  if (text) await navigator.clipboard.writeText(text);
}

// ─────────────────────────────
// UTIL
// ─────────────────────────────
function formatTime(mins) {
  const m = Math.floor(mins);
  const s = 0;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}