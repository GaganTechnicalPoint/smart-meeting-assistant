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

let participantsInterval = null;
const PARTICIPANTS_REFRESH_MS = 10000;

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
    const tab = await new Promise(r => chrome.tabs.get(captureTabId, r));
    if (!tab) return;
    const urlStr = tab.url || tab.pendingUrl || '';
    const files = ['shared/logger.js'];
    if (urlStr.includes('meet.google.com')) files.push('google_meet_participants.js');
    if (urlStr.includes('zoom.us')) files.push('zoom-participants.js');
    files.push('content.js');

    await chrome.scripting.executeScript({
      target: { tabId: captureTabId },
      files
    });
  } catch {}

  try {
    chrome.tabs.sendMessage(captureTabId, { type: 'GET_PARTICIPANTS' }, async (res) => {
      if (chrome.runtime.lastError) return;
      if (!res?.participants) return;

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
      if (res.hostName) patch.hostName = res.hostName;
      await chrome.storage.local.set(patch);
    });
  } catch {}
}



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
let persistChatCtxTimer = null;

/** Persist recent captions to storage so Ask AI still sees them after SW restarts and between /process runs. */
function schedulePersistChatContext() {
  if (persistChatCtxTimer) clearTimeout(persistChatCtxTimer);
  persistChatCtxTimer = setTimeout(() => {
    persistChatCtxTimer = null;
    const tail = fullTranscript.slice(-120).join('\n').trim();
    if (!tail) return;
    updateMeetingData({
      chatContextTranscript: tail.slice(-12000),
      transcriptLength: fullTranscript.length
    });
  }, 350);
}

// ───────────────── PROCESS TRANSCRIPT ─────────────────
async function processTranscript(text) {
  await updateMeetingData({ sttStatus: 'online' });

  if (text) {
    fullTranscript.push(text);
    fullTranscript = fullTranscript.slice(-10000);
    schedulePersistChatContext();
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

// ─────────────────── FOLLOWUP EXECUTION ─────────────────
// meetingRecord (optional): pass an archived meeting object for the resend path.
// When provided, its .participants and metadata are used instead of the deleted
// live 'participants' / 'meetingData' keys in chrome.storage.local.
// When omitted (live-meeting end path), falls back to the live storage keys as before.
async function executeFollowup(meetingRecord) {
  const { meetingData, participants: liveParticipants } =
    await chrome.storage.local.get(['meetingData', 'participants']);
  const { llmConfig, emailConfig } =
    await chrome.storage.sync.get(['llmConfig', 'emailConfig', 'emailDirectory']);

  const base = llmConfig?.apiBase || apiBase || DEFAULT_API_BASE;

  // FIX(C): Use the archived meeting record when provided (resend path),
  // otherwise fall back to live meetingData (auto-send at meeting end).
  const m = meetingRecord || meetingData || {};

  const emailCfg = emailConfig || {};
  const emailDirectory = (emailConfig?.emailDirectory) || (await chrome.storage.sync.get(['emailDirectory'])).emailDirectory || {};

  const normalizeNameKey = (name) =>
    String(name || '')
      .replace(/\((Host|Organiser|Organizer|You|Me|Guest|Co-host)\)/gi, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

  // FIX(C): For the resend path the live 'participants' key has already been
  // deleted by END_MEETING cleanup, so use the archived record's participants.
  // For the live path (meetingRecord is null) keep the original liveParticipants.
  const rawParticipants = (meetingRecord ? m.participants : liveParticipants) || [];

  const payload = {
    title: m.platform || 'Meeting Summary',
    summary: m.summary || '',
    action_items: m.rawTasks || [],
    decisions: m.decisions || [],
    next_steps: m.nextSteps || [],
    participants: rawParticipants.map((p) => {
      const name = typeof p === 'string' ? p : (p.name || '');
      const existingEmail = typeof p === 'object' ? p.email : null;
      const isHost = typeof p === 'object' && p.isHost === true;
      const key = normalizeNameKey(name);
      
      let resolvedEmail = existingEmail || emailDirectory[key] || null;
      
      // Phase E: Override with default host email if configured and this participant is the host
      if (isHost && emailCfg.hostEmail) {
        resolvedEmail = emailCfg.hostEmail;
      }
      
      return { name, email: resolvedEmail };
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

      // Inject smart content script payload
      try {
        const urlStr = tabs[0].url || tabs[0].pendingUrl || '';
        const files = ['shared/logger.js'];
        if (urlStr.includes('meet.google.com')) files.push('google_meet_participants.js');
        if (urlStr.includes('zoom.us')) files.push('zoom-participants.js');
        files.push('content.js');

        await chrome.scripting.executeScript({
          target: { tabId },
          files
        });
        console.log('[SMA] ✅ Smart content payload injected');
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

      // Auto-refresh participants every 10s while recording
      if (participantsInterval) clearInterval(participantsInterval);
      participantsInterval = setInterval(refreshParticipantsNow, PARTICIPANTS_REFRESH_MS);

      sendResponse?.({ ok: true });
    });
    return true;
  }

  if (msg.type === 'STOP_CAPTURE') {
    // FIX(Phase1-C): use the stored captureTabId, not the currently active tab.
    // Previously this queried { active: true } which sent the stop message to
    // whichever tab was focused at click-time — wrong if the user had switched tabs.
    const targetTabId = captureTabId;
    captureTabId = null;
    if (participantsInterval) { clearInterval(participantsInterval); participantsInterval = null; }
    if (targetTabId) {
      chrome.tabs.sendMessage(targetTabId, { type: 'STOP_CAPTURE' }, () => {
        void chrome.runtime.lastError; // suppress 'no receiver' error if tab is already closed
      });
    }
    sendResponse?.({ ok: true });
    return true;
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
    (async () => {
      const { meetingData, participants, meetings } = await chrome.storage.local.get(['meetingData', 'participants', 'meetings']);
      const m = meetingData || {};

      const fromMemory = fullTranscript.length
        ? fullTranscript.slice(-100).join('\n').trim()
        : '';
      const fromStorage = (
        m.chatContextTranscript ||
        m.transcriptHistory ||
        ''
      ).trim();
      const transcriptBlock = (fromMemory || fromStorage).slice(-10000);

      const parts = [];

      parts.push(
        '=== MEETING SUMMARY (authoritative overview — use for “what is happening” / recap) ===\n' +
          (String(m.summary || '').trim() ||
            '(Not synced from server yet — rely on LIVE CAPTIONS below if present.)')
      );

      // --- LIVE PARTICIPANTS ---
      if (Array.isArray(participants) && participants.length) {
        const pNames = participants.map(p => typeof p === 'string' ? p : p.name).filter(Boolean).join(', ');
        if (pNames) {
          parts.push('=== LIVE PARTICIPANTS ===\n' + pNames);
        }
      }

      if (Array.isArray(m.rawTasks) && m.rawTasks.length) {
        const taskLines = m.rawTasks
          .map((t) => {
            if (typeof t === 'string') return `- ${t}`;
            const who = t.assigned_to || t.who || '';
            const what = t.task || t.description || '';
            return who ? `- (${who}) ${what}` : `- ${what}`;
          })
          .filter(Boolean)
          .join('\n');
        if (taskLines) parts.push('=== ACTION ITEMS ===\n' + taskLines);
      }

      if (Array.isArray(m.decisions) && m.decisions.length) {
        parts.push(
          '=== DECISIONS ===\n' +
            m.decisions.map((d) => String(d).trim()).filter(Boolean).join('\n')
        );
      }
      if (Array.isArray(m.nextSteps) && m.nextSteps.length) {
        parts.push(
          '=== NEXT STEPS ===\n' +
            m.nextSteps.map((s) => String(s).trim()).filter(Boolean).join('\n')
        );
      }
      if (Array.isArray(m.keyTopics) && m.keyTopics.length) {
        parts.push(
          '=== KEY TOPICS ===\n' +
            m.keyTopics.map((k) => String(k).trim()).filter(Boolean).join(', ')
        );
      }

      parts.push(
        '=== LIVE CAPTIONS / TRANSCRIPT (recent; detail) ===\n' +
          (transcriptBlock ||
            '(No captions yet — start capture or wait for live transcription.)')
      );

      // --- PAST MEETINGS HISTORY ---
      const allMeetings = Object.values(meetings || {});
      if (allMeetings.length > 0) {
        const pastContext = allMeetings
          .filter(past => past.id !== m.meetingId) // prevent duplicating active meeting
          .sort((a, b) => (b.startTime || 0) - (a.startTime || 0))
          .slice(0, 3)
          .map(past => {
            const dateStr = new Date(past.startTime || 0).toLocaleString();
            let block = `Meeting ID: ${past.id} (${dateStr})\nSummary: ${past.summary || 'None'}`;
            if (past.rawTasks && past.rawTasks.length) {
              const acts = past.rawTasks.map(t => typeof t === 'string' ? t : t.task || '').filter(Boolean).join('. ');
              if (acts) block += `\nTasks: ${acts}`;
            }
            if (past.participants && past.participants.length) {
              const pNames = past.participants.map(p => typeof p === 'string' ? p : p.name).filter(Boolean).join(', ');
              if (pNames) block += `\nParticipants: ${pNames}`;
            }
            return block;
          })
          .join('\n\n');
        
        if (pastContext) {
          parts.push('=== RECENT PAST MEETINGS ===\n' + pastContext);
        }
      }

      const context = parts.join('\n\n').slice(0, 12000);
      const reply = await callChat(msg.query, context);
      sendResponse({ aiResponse: reply });
    })();
    return true;
  }

  if (msg.type === 'END_MEETING' || msg.type === 'MEETING_ENDED_AUTO') {
    (async () => {
      // 1. STOP CAPTURE automatically if triggered via AUTO
      if (msg.type === 'MEETING_ENDED_AUTO' && captureTabId) {
        chrome.tabs.sendMessage(captureTabId, { type: 'STOP_CAPTURE' });
        captureTabId = null;
        if (participantsInterval) clearInterval(participantsInterval);
      }

      // 2. ARCHIVE
      const { meetingData, participants } = await chrome.storage.local.get(['meetingData', 'participants']);
      if (!meetingData) {
        sendResponse?.({ ok: true, archived: false });
        return;
      }

      const { meetings } = await chrome.storage.local.get(['meetings']);
      const existing = meetings || {};
      const id = meetingData.meetingId || `meeting_${Date.now()}`;

      // FIX: if the live 'participants' key is empty (e.g. START_CAPTURE was never
      // clicked so participantsInterval never ran), check whether meetingData itself
      // carries a participants array from a prior merge. This handles the case where
      // participants were fetched via the popup's fetchParticipants() path which
      // writes to chrome.storage.local.participants directly.
      const finalParticipants = (participants && participants.length > 0)
        ? participants
        : (meetingData.participants || []);

      console.log(`[SMA] 📦 Archiving meeting ${id} with ${finalParticipants.length} participants:`, finalParticipants);
      if (finalParticipants.length === 0) {
        console.warn(`[SMA] ⚠️ Meeting ${id} archived with NO participants. Was START_CAPTURE clicked? Was the meeting long enough for the 10s poll to fire?`);
      }

      existing[id] = {
        ...meetingData,
        participants: finalParticipants,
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
      await chrome.storage.local.remove(['meetingData', 'participants', 'participantSnapshots']);

      sendResponse?.({ ok: true, archived: true, id });
    })();
    return true;
  }
  if (msg.type === 'SEND_FOLLOWUP_NOW') {
    (async () => {
      try {
        // FIX(C): If the caller provides a meetingId (resend from dashboard),
        // look up the archived meeting and pass it to executeFollowup so it uses
        // that record's participants instead of the already-deleted live keys.
        let record = null;
        if (msg.meetingId) {
          const { meetings } = await chrome.storage.local.get(['meetings']);
          record = (meetings || {})[msg.meetingId] || null;
          if (!record) {
            console.warn('[SMA] SEND_FOLLOWUP_NOW: meetingId', msg.meetingId, 'not found in archive');
          }
        }
        const data = await executeFollowup(record);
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
    chrome.storage.local.remove(['meetingData', 'participants', 'participantSnapshots', 'profileName', 'hostName']);
    sendResponse?.({ ok: true });
  }

  // ───────────────── DASHBOARD HANDLERS ─────────────────
  if (msg.type === 'DASHBOARD_GET_STATS') {
    (async () => {
      const { meetings } = await chrome.storage.local.get(['meetings']);
      const allMeetings = Object.values(meetings || {});
      
      const totalMeetings = allMeetings.length;
      const totalMinutes = allMeetings.reduce((sum, m) => sum + (m.durationMinutes || 0), 0);
      const totalHours = Math.round(totalMinutes / 60 * 10) / 10;
      const avgDuration = totalMeetings > 0 ? Math.round(totalMinutes / totalMeetings) : 0;
      
      const platformDist = { 'Google Meet': 0, 'Zoom': 0, 'Microsoft Teams': 0 };
      allMeetings.forEach(m => {
        const p = m.platform || '';
        if (p.toLowerCase().includes('meet')) platformDist['Google Meet']++;
        else if (p.toLowerCase().includes('zoom')) platformDist['Zoom']++;
        else if (p.toLowerCase().includes('teams')) platformDist['Microsoft Teams']++;
      });
      
      const participantCounts = {};
      allMeetings.forEach(m => {
        (m.participants || []).forEach(p => {
          const name = typeof p === 'string' ? p : p.name;
          if (name) participantCounts[name] = (participantCounts[name] || 0) + 1;
        });
      });
      const topParticipants = Object.entries(participantCounts)
        .sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count }));
      
      const dayCounts = [0, 0, 0, 0, 0, 0, 0];
      allMeetings.forEach(m => {
        const day = new Date(m.startTime || 0).getDay();
        dayCounts[day]++;
      });
      
      const topicCounts = {};
      allMeetings.forEach(m => {
        (m.keyTopics || []).forEach(t => {
          const topic = typeof t === 'string' ? t : t.topic || t;
          if (topic) topicCounts[topic] = (topicCounts[topic] || 0) + 1;
        });
      });
      const topTopics = Object.entries(topicCounts).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([topic, count]) => ({ topic, count }));
      
      sendResponse?.({
        totalMeetings,
        totalHours,
        totalTasks: allMeetings.reduce((sum, m) => sum + (m.rawTasks?.length || 0), 0),
        avgDuration,
        platformDistribution: platformDist,
        topParticipants,
        activityByDay: dayCounts,
        topTopics
      });
    })();
    return true;
  }

  if (msg.type === 'DASHBOARD_GET_MEETINGS') {
    (async () => {
      const { meetings } = await chrome.storage.local.get(['meetings']);
      const allMeetings = Object.values(meetings || {});
      
      const page = msg.page || 1;
      const limit = msg.limit || 20;
      const platform = msg.platform;
      const search = msg.search?.toLowerCase();
      
      let filtered = allMeetings;
      if (platform && platform !== 'all') {
        filtered = filtered.filter(m => m.platform === platform);
      }
      if (search) {
        filtered = filtered.filter(m => 
          (m.summary || '').toLowerCase().includes(search) ||
          (m.platform || '').toLowerCase().includes(search)
        );
      }
      
      const sorted = filtered.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
      const start = (page - 1) * limit;
      const paged = sorted.slice(start, start + limit);
      
      sendResponse?.({
        meetings: paged,
        total: filtered.length,
        page,
        limit
      });
    })();
    return true;
  }

  if (msg.type === 'DASHBOARD_GET_TASKS') {
    (async () => {
      const { meetings } = await chrome.storage.local.get(['meetings']);
      const allMeetings = Object.values(meetings || {});
      
      const allTasks = allMeetings.flatMap(m => 
        (m.rawTasks || []).map(t => ({ ...t, meetingId: m.id, platform: m.platform, date: m.startTime }))
      );
      
      const assigned = allTasks.filter(t => t.assigned_to).length;
      
      sendResponse?.({
        total: allTasks.length,
        assigned,
        unassigned: allTasks.length - assigned,
        tasks: allTasks
      });
    })();
    return true;
  }

  return true;
});

// ───────────────── REAL-TIME SPA PLATFORM TRACKER ─────────────────
function evaluateTabUrlForPlatform(url) {
  if (!url) return null;
  if (url.includes('meet.google.com')) return 'Google Meet';
  if (url.includes('zoom.us')) return 'Zoom';
  if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) return 'Microsoft Teams';
  return null;
}

function processTabForPlatform(tab) {
  // FIX(Phase1-B): guard on captureTabId ONLY.
  // Old guard (captureTabId === null && meetingStartTime === null) meant that once
  // meetingStartTime was set, this function ran for EVERY tab switch and kept
  // re-writing the stale startTime into storage — keeping the popup timer alive
  // indefinitely even after the meeting tab was closed.
  if (captureTabId === null) return;
  const platform = evaluateTabUrlForPlatform(tab.url || tab.pendingUrl);
  if (platform) {
    currentPlatform = platform;
    if (!meetingStartTime) {
      meetingStartTime = Date.now();
      meetingId = `meeting_${Date.now()}`;
    }
    updateMeetingData({
      platform: currentPlatform,
      meetingId,
      startTime: meetingStartTime
    });
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    processTabForPlatform(tab);
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  chrome.tabs.get(activeInfo.tabId, (tab) => {
    if (!chrome.runtime.lastError && tab) {
      processTabForPlatform(tab);
    }
  });
});

// FIX(Phase1-A): Handle meeting tab being closed by the user.
// Previously there was NO onRemoved listener, so when the Meet tab was closed:
//   - captureTabId remained pointing to the dead tab
//   - meetingStartTime stayed set in memory
//   - meetingData.startTime persisted in storage
//   - popup reopened → loadData() read stale startTime → timer kept running
// This listener clears in-memory state and resets storage so the popup stops.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== captureTabId) return; // only care about the active capture tab

  console.log('[SMA] 🗑 Capture tab', tabId, 'closed — clearing meeting state');

  captureTabId = null;
  meetingStartTime = null;
  meetingId = null;
  fullTranscript = [];
  if (participantsInterval) { clearInterval(participantsInterval); participantsInterval = null; }

  // Clear startTime in storage so the popup live-clock stops on next read.
  // We do NOT archive here — the meeting-end archive path requires meetingData
  // which may still be intact; let the user click End Meeting for a clean archive.
  updateMeetingData({ startTime: null, platform: null });
});

console.log('[SMA] ✅ Background FINAL loaded with SPA Tracker');