// Smart Meeting Assistant — Background Service Worker (FINAL v8 CLEAN)

importScripts('shared/logger.js', 'shared/messaging.js');

const DEFAULT_API_BASE = 'http://localhost:8000';
const LLM_TIMEOUT = 20000;
const HEALTH_INTERVAL = 30000;

let fullTranscript = [];
let currentPlatform = 'Unknown';
let apiBase = DEFAULT_API_BASE;
let meetingStartTime = null;
let meetingId = null;
let captureTabId = null;

const PARTICIPANTS_REFRESH_ALARM = 'participants_refresh';
const PARTICIPANTS_REFRESH_MINUTES = 1;

// ───────────────── INIT ─────────────────
chrome.storage.sync.get(['llmConfig'], async (result) => {
  apiBase = result.llmConfig?.apiBase || DEFAULT_API_BASE;
  checkHealth();
});

// ───────────────── HEALTH CHECK ─────────────────
async function checkHealth() {
  try {
    const resp = await fetch(`${apiBase}/health`, {
      signal: AbortSignal.timeout(5000)
    });

    const data = await resp.json();

    updateMeetingData({
      llmStatus: data.status === 'online' ? 'llm' : 'offline',
      llmModel: data.model || 'unknown'
    });

  } catch {
    updateMeetingData({ llmStatus: 'offline' });
  }
}

setInterval(checkHealth, HEALTH_INTERVAL);

async function refreshParticipantsNow() {
  if (!captureTabId) return;

  try {
    // Ensure content script is available
    await chrome.scripting.executeScript({
      target: { tabId: captureTabId },
      files: ['shared/logger.js', 'content.js']
    });
  } catch {}

  try {
    chrome.tabs.sendMessage(captureTabId, { type: 'GET_PARTICIPANTS' }, async (res) => {
      if (chrome.runtime.lastError) return;
      if (!res?.participants) return;

      const unique = [...new Set(res.participants)];
      const emails = res.emails || {};
      const list = unique.map((name) => {
        // Strip (Host) suffix for email lookup key
        const rawName = name.replace(/\s*\(Host\)\s*$/i, '').trim();
        return { name, email: emails[rawName] || emails[name] || null };
      });

      const patch = { participants: list };
      if (res.selfName) patch.profileName = res.selfName;
      if (res.hostName) patch.hostName = res.hostName;
      await chrome.storage.local.set(patch);
    });
  } catch {}
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === PARTICIPANTS_REFRESH_ALARM) {
    refreshParticipantsNow();
  }
});

// ───────────────── STORAGE ─────────────────
async function updateMeetingData(patch) {
  const result = await chrome.storage.local.get(['meetingData']);

  await chrome.storage.local.set({
    meetingData: { ...(result.meetingData || {}), ...patch }
  });
}

// ───────────────── LLM PROCESS ─────────────────
async function callLLM(transcript) {
  try {
    const resp = await fetch(`${apiBase}/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript }),
      signal: AbortSignal.timeout(LLM_TIMEOUT)
    });

    return await resp.json();

  } catch (e) {
    console.warn('[SMA LLM]', e.message);
    return null;
  }
}

let isProcessingLLM = false;
let pendingProcessTimer = null;

// ───────────────── PROCESS TRANSCRIPT ─────────────────
async function processTranscript(text) {
  await updateMeetingData({ sttStatus: 'online' });

  if (text) {
    fullTranscript.push(text);
    fullTranscript = fullTranscript.slice(-10000);
  }

  // Prevent DDoS-ing the local LLM if it's already still processing
  // Just accumulate the text and schedule a catch-up run later
  if (isProcessingLLM) {
    if (pendingProcessTimer) clearTimeout(pendingProcessTimer);
    pendingProcessTimer = setTimeout(() => processTranscript(null), 4000);
    return;
  }

  isProcessingLLM = true;
  if (pendingProcessTimer) clearTimeout(pendingProcessTimer);

  try {
    const recent = fullTranscript.slice(-300).join(' ').trim();
    if (!recent) return;

    console.log('[SMA] 🔄 Sending to /process');

    const extracted = await callLLM(recent);

    if (!extracted) {
      console.warn('[SMA] ❌ LLM failed');
      return;
    }

    const { meetingData: prev } = await chrome.storage.local.get(['meetingData']);
    const base = prev || {};
    const start = base.startTime || meetingStartTime || Date.now();
    const durationMinutes = Math.max(0, Math.floor((Date.now() - start) / 60000));
    checkTimeLimitWarnings(durationMinutes);

    const updated = {
      ...base,
      summary: extracted.summary || '',
      rawTasks: extracted.tasks || [],
      decisions: extracted.decisions || [],
      keyTopics: extracted.key_topics || [],
      nextSteps: extracted.next_steps || [],
      sentiment: extracted.sentiment || 'neutral',
      lastUpdate: new Date().toLocaleTimeString(),
      platform: currentPlatform,
      meetingId,
      startTime: start,
      durationMinutes,
      transcriptLength: fullTranscript.length,
      transcriptHistory: fullTranscript.join('\n')
    };

    await chrome.storage.local.set({ meetingData: updated });
  } finally {
    isProcessingLLM = false;
  }

  console.log('[SMA] ✅ UI updated');
}

// ───────────────── TIME WARNING ─────────────────
let timeWarningSent = false;
function checkTimeLimitWarnings(mins) {
  if (timeWarningSent || !currentPlatform) return;
  
  if (currentPlatform === 'Zoom' && mins >= 35) {
     timeWarningSent = true;
     chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: 'Smart Meeting Assistant', message: `Zoom meeting approaching 40-min limit in ${40 - mins} mins.` });
  } else if ((currentPlatform === 'Google Meet' || currentPlatform === 'Microsoft Teams') && mins >= 45) {
     timeWarningSent = true;
     chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title: 'Smart Meeting Assistant', message: `${currentPlatform} meeting approaching 50-min target in ${50 - mins} mins.` });
  }
}

// ───────────────── CHAT ─────────────────
// Include meeting transcript as context so AI can answer meeting-specific questions
async function callChat(message, context) {
  try {
    const payload = { message };
    if (context) payload.context = context;

    const resp = await fetch(`${apiBase}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });

    const data = await resp.json();
    return data.aiResponse || 'No response';

  } catch (e) {
    console.error('[SMA Chat]', e);
    return 'Error talking to AI. Make sure the backend (app.py) is running.';
  }
}

// ───────────────── FOLLOWUP EXECUTION ─────────────────
async function executeFollowup() {
  const { meetingData, participants, profileName } =
    await chrome.storage.local.get(['meetingData', 'participants', 'profileName']);
  const { llmConfig, emailConfig } =
    await chrome.storage.sync.get(['llmConfig', 'emailConfig', 'emailDirectory']);

  const base = llmConfig?.apiBase || apiBase || DEFAULT_API_BASE;
  const m = meetingData || {};
  const emailCfg = emailConfig || {};
  const emailDirectory = (emailConfig?.emailDirectory) || (await chrome.storage.sync.get(['emailDirectory'])).emailDirectory || {};

  const normalizeNameKey = (name) =>
    String(name || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

  const payload = {
    title: m.platform || 'Meeting Summary',
    summary: m.summary || '',
    action_items: m.rawTasks || [],
    decisions: m.decisions || [],
    next_steps: m.nextSteps || [],
    participants: (participants || []).map((p) => {
      const name = p.name;
      const key = normalizeNameKey(name);
      return { name, email: p.email || emailDirectory[key] || null };
    }),
    smtp_user: emailCfg.smtpUser || '',
    smtp_password: emailCfg.smtpPassword || '',
    smtp_host: emailCfg.smtpHost || 'smtp.gmail.com',
    smtp_port: parseInt(emailCfg.smtpPort, 10) || 587,
    meeting_start: new Date(m.startTime || Date.now()).toLocaleTimeString(),
    meeting_end: new Date(m.endTime || Date.now()).toLocaleTimeString(),
    meeting_date: new Date(m.startTime || Date.now()).toLocaleDateString(),
    meeting_duration: m.durationMinutes || 0
  };

  console.log('[SMA] 📨 Sending Followup Payload to:', `${base.replace(/\/+$/, '')}/send_followup`);

  const resp = await fetch(`${base.replace(/\/+$/, '')}/send_followup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.detail || data?.error || `HTTP ${resp.status}`);
  return data;
}

// ───────────────── MESSAGE HANDLER ─────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'CONTENT_READY') {
    console.log('[SMA] 🔗 content.js connected');
    sendResponse?.({ ok: true });
    return true;
  }

  if (msg.type === 'UPDATE_LLM_CONFIG') {
    apiBase = msg.config?.apiBase || DEFAULT_API_BASE;
    checkHealth();
    sendResponse?.({ ok: true });
    return true;
  }

  if (msg.type === 'START_CAPTURE') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tabId = tabs[0].id;
      captureTabId = tabId;

      // Inject content script
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['shared/logger.js', 'content.js']
        });
        console.log('[SMA] ✅ content.js injected');
      } catch (e) {
        console.warn('[SMA] Injection skipped (already exists):', e.message);
      }

      // ── Get tab audio stream ID via tabCapture API (MV3-compatible) ──
      // This is more reliable than getDisplayMedia: it captures ALL tab audio
      // (other participants, system sounds) without requiring a screen-share dialog.
      let streamId = null;
      try {
        streamId = await new Promise((resolve, reject) => {
          chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(id);
            }
          });
        });
        console.log('[SMA] ✅ tabCapture stream ID obtained:', streamId ? 'yes' : 'no');
      } catch (e) {
        console.warn('[SMA] tabCapture.getMediaStreamId failed, will fallback to getDisplayMedia:', e.message);
      }

      // Send START_CAPTURE with the stream ID (content.js uses it for getUserMedia)
      chrome.tabs.sendMessage(tabId, { type: 'START_CAPTURE', streamId });

      // Auto-refresh participants every minute while recording
      try {
        chrome.alarms.create(PARTICIPANTS_REFRESH_ALARM, { periodInMinutes: PARTICIPANTS_REFRESH_MINUTES });
      } catch {}

      sendResponse?.({ ok: true });
    });
    return true;
  }

  if (msg.type === 'STOP_CAPTURE') {
  chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
    const tabId = tabs[0].id;

    chrome.tabs.sendMessage(tabId, { type: 'STOP_CAPTURE' });
    captureTabId = null;
    try { chrome.alarms.clear(PARTICIPANTS_REFRESH_ALARM); } catch {}
    sendResponse?.({ ok: true });
  });
  }

  if (msg.type === 'NEW_CAPTION') {
    processTranscript(msg.text);
    sendResponse?.({ ok: true });
  }

  if (msg.type === 'PLATFORM_DETECTED') {
    currentPlatform = msg.platform;

    if (!meetingStartTime) {
      meetingStartTime = Date.now();
      meetingId = `meeting_${Date.now()}`;
    }

    updateMeetingData({
      platform: currentPlatform,
      meetingId,
      startTime: meetingStartTime
    });
    sendResponse?.({ ok: true });
  }

  if (msg.type === 'CHAT_QUERY') {
    // Build context from recent transcript so AI can answer meeting-specific questions
    const recentContext = fullTranscript.slice(-50).join(' ').slice(-3000);
    callChat(msg.query, recentContext || '').then(reply => {
      sendResponse({ aiResponse: reply });
    });
    return true;
  }

  if (msg.type === 'END_MEETING' || msg.type === 'MEETING_ENDED_AUTO') {
    (async () => {
      // 1. STOP CAPTURE automatically if triggered via AUTO
      if (msg.type === 'MEETING_ENDED_AUTO' && captureTabId) {
        chrome.tabs.sendMessage(captureTabId, { type: 'STOP_CAPTURE' });
        captureTabId = null;
        try { chrome.alarms.clear(PARTICIPANTS_REFRESH_ALARM); } catch {}
      }

      // 2. ARCHIVE
      const { meetingData } = await chrome.storage.local.get(['meetingData']);
      if (!meetingData) {
        sendResponse?.({ ok: true, archived: false });
        return;
      }

      const { meetings } = await chrome.storage.local.get(['meetings']);
      const existing = meetings || {};
      const id = meetingData.meetingId || `meeting_${Date.now()}`;

      existing[id] = {
        ...meetingData,
        id,
        startTime: meetingStartTime || Date.now(),
        endTime: Date.now(),
        transcriptLength: fullTranscript.length,
        transcriptHistory: fullTranscript.join('\n')
      };

      await chrome.storage.local.set({ meetings: existing });

      // 3. AUTO SEND EMAIL
      const { emailConfig } = await chrome.storage.sync.get(['emailConfig']);
      if (emailConfig?.enabled && emailConfig?.autoSend) {
         console.log('[SMA] 📧 Auto-sending follow-up emails...');
         executeFollowup().then((res) => {
           console.log('[SMA] 📨 Auto-Followup Success:', res.sent);
         }).catch(err => {
           console.error('[SMA] ❌ Auto-Followup Failed:', err);
         });
      }

      fullTranscript = [];
      meetingStartTime = null;
      meetingId = null;
      await chrome.storage.local.remove('meetingData');

      sendResponse?.({ ok: true, archived: true, id });
    })();
    return true;
  }
  if (msg.type === 'SEND_FOLLOWUP_NOW') {
    (async () => {
      try {
        const data = await executeFollowup();
        sendResponse?.({ ok: true, ...data });
      } catch (e) {
        console.error('[SMA Followup]', e);
        sendResponse?.({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  if (msg.type === 'CLEAR_DATA') {
    fullTranscript = [];
    meetingStartTime = null;
    meetingId = null;
    chrome.storage.local.remove('meetingData');
    sendResponse?.({ ok: true });
  }

  return true;
});

console.log('[SMA] ✅ Background FINAL v8 loaded');