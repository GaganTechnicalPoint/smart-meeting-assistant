let activeTrackers = [];
let isCapturing = false;
let recordedChunks = [];
const WS_STATES = {
  IDLE: 'IDLE',
  CONNECTING: 'CONNECTING',
  STREAMING: 'STREAMING',
  DRAINING: 'DRAINING',
  CLOSED: 'CLOSED'
};
const CHUNK_MS_DEFAULT = 7000;
const CHUNK_MS_SLOW = 8000;
const DRAIN_TIMEOUT_MS = 7000;
const CONTROL_RETRY_DELAY_MS = 300;
const CONTROL_MAX_RETRIES = 2;
let captureState = WS_STATES.IDLE;
console.log('[SMA] ✅ content.js loaded');

chrome.runtime.sendMessage({ type: 'CONTENT_READY' });

// ───────────────── PLATFORM DETECTION ─────────────────
function detectPlatform() {
  const url = window.location.href;

  if (url.includes('meet.google.com')) return 'Google Meet';
  if (url.includes('zoom.us')) return 'Zoom';
  if (url.includes('teams.microsoft.com')) return 'Microsoft Teams';

  return 'Unknown';
}

function getParticipants() {
  const url = window.location.href;

  function normalizeName(raw) {
    let t = (raw || '')
      .replace(/\(You\)/gi, '')
      .replace(/\(Host\)/gi, '')
      .replace(/\(Organiser\)/gi, '')
      .replace(/\(Organizer\)/gi, '')
      .replace(/\(Presentation\)/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!t) return '';

    // Fix "NameName" duplication caused by nested spans in Google Meet DOM
    if (t.length >= 4 && t.length <= 120 && t.length % 2 === 0) {
      const half = t.length / 2;
      if (t.slice(0, half) === t.slice(half)) t = t.slice(0, half).trim();
    }

    return t;
  }

  // ── Extremely strict blocklist of Google Meet UI strings ──
  const MEET_UI_GARBAGE = new Set([
    'turn on camera', 'turn off camera', 'share screen', 'send a reaction',
    'turn on captions', 'turn off captions', 'leave call', 'end call',
    'more options', 'more actions', 'raise hand', 'lower hand',
    'mute microphone', 'unmute microphone', 'mute', 'unmute',
    'present now', 'stop presenting', 'recording', 'stop recording',
    'activities', 'people', 'chat', 'information', 'host controls',
    'you', 'in this call', 'contributors', 'viewers only',
    'call details', 'meeting details', 'joining info', 'attachments',
    'admit', 'deny', 'remove', 'pin', 'unpin', 'add people',
    'ask to unmute', 'backgrounds and effects', 'apply visual effects',
    'change layout', 'full screen', 'enter full screen', 'exit full screen',
    'open in new window', 'zoom in', 'reframe', 'meeting timer',
    'captions', 'whiteboard', 'breakout rooms', 'polls', 'q&a',
    'close', 'back', 'search', 'cancel', 'settings', 'send',
    'turn on mic', 'turn off mic', 'call feature notifications and actions',
    'call is open to anyone', 'no one else is here', 'waiting for others',
    'you are presenting', 'someone is presenting', 'return to home screen',
    'google meet', 'meet', 'toggle camera', 'toggle mic',
  ]);

  function isLikelyPersonName(t) {
    if (!t) return false;
    if (t.length < 2 || t.length > 60) return false;

    const lower = t.toLowerCase();

    // Block exact Match against known UI strings
    if (MEET_UI_GARBAGE.has(lower)) return false;

    // Block if it starts with known action verbs
    if (/^(turn |share |send |leave |end |raise |lower |stop |start |present|admit |deny |remove |ask |apply |change |open |close |back$|search|cancel|mute|unmute)/i.test(t)) return false;

    // Block icon-like material tokens
    if (/^(more_vert|zoom_in|open_in_new|open_in_full|keep(_outline)?|mic_none|mic_off|mic|volume_off|volume_up|arrow_back|close|send|person_add|devices|videocam|videocam_off|present_to_all|pan_tool|call_end|push_pin|screen_share)$/i.test(t)) return false;

    // Block if no letters
    if (!/[A-Za-z]/.test(t)) return false;
    if (t.includes('@')) return false;
    if (/^\d+$/.test(t)) return false;

    // Block if too many words (real names are typically 1-4 words)
    if (t.split(' ').length > 5) return false;

    // Must start with a letter and end with a letter/digit (allows "Gagan's Technical Point")
    if (!/^[A-Za-z]/.test(t)) return false;
    if (!/[A-Za-z0-9]$/.test(t)) return false;

    // Block strings that are purely lowercase common English words (likely UI elements)
    const commonUI = /^(contributors|viewers only|in this call|people|chat|activities|information|details|settings|you|host|recording|captions|presenting)$/i;
    if (commonUI.test(t)) return false;

    return true;
  }

  // Google Meet — precision participant scraper
  if (url.includes('meet.google.com')) {
    const candidates = new Map(); // name → { email, isHost, isSelf }
    let selfName = '';
    let hostName = '';

    // ── Strategy 1: Participant panel list (most reliable) ──
    // When the People panel is open, names appear in specific list items
    // The panel uses [data-participant-id] elements with name spans inside
    const participantEls = document.querySelectorAll('[data-participant-id]');
    for (const el of participantEls) {
      // Get the name from the inner text content of the participant tile
      // The .Ncfvpd class is a known Google Meet name label class
      const nameEl = el.querySelector('.Ncfvpd') || el.querySelector('[data-self-name]');
      const raw = nameEl ? nameEl.textContent.trim() : '';

      if (!raw) continue;

      const isYou = raw.includes('(You)');
      const isHost = raw.includes('(Host)') || raw.includes('(Organiser)') || raw.includes('(Organizer)');
      const clean = normalizeName(raw);

      if (!clean || !isLikelyPersonName(clean)) continue;

      if (isYou) selfName = clean;
      if (isHost) hostName = clean;

      candidates.set(clean, {
        email: null,
        isHost,
        isSelf: isYou
      });
    }

    // ── Strategy 2: Hovercard email extraction (Workspace accounts) ──
    document.querySelectorAll('[data-hovercard-id]').forEach(el => {
      const email = el.getAttribute('data-hovercard-id');
      if (!email || !email.includes('@')) return;

      // Walk up to find the closest participant container & name
      const parentParticipant = el.closest('[data-participant-id]');
      if (parentParticipant) {
        const nameEl = parentParticipant.querySelector('.Ncfvpd');
        if (nameEl) {
          const clean = normalizeName(nameEl.textContent);
          if (clean && candidates.has(clean)) {
            candidates.get(clean).email = email;
          } else if (clean && isLikelyPersonName(clean)) {
            candidates.set(clean, { email, isHost: false, isSelf: false });
          }
        }
      }
    });

    // ── Strategy 3: Video tile name overlays (fallback when panel is closed) ──
    // These are the small name labels on each video tile
    if (candidates.size === 0) {
      const tileNames = document.querySelectorAll('[data-participant-id] .Ncfvpd, [data-self-name]');
      for (const el of tileNames) {
        const raw = el.textContent.trim();
        if (!raw) continue;

        const isYou = raw.includes('(You)');
        const isHost = raw.includes('(Host)');
        const clean = normalizeName(raw);

        if (!clean || !isLikelyPersonName(clean)) continue;

        if (isYou) selfName = clean;
        if (isHost) hostName = clean;

        if (!candidates.has(clean)) {
          candidates.set(clean, { email: null, isHost, isSelf: isYou });
        }
      }
    }

    // Build the final result
    const emails = {};
    const participantList = [];

    for (const [name, info] of candidates) {
      if (info.email) emails[name] = info.email;
      participantList.push({
        name: info.isHost ? `${name} (Host)` : name,
        rawName: name
      });
    }

    return { participants: participantList.map(p => p.name), emails, selfName, hostName };
  }

  // Microsoft Teams (best-effort)
  if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) {
    const candidates = new Set();
    const els = document.querySelectorAll('[data-tid] span, [aria-label] span, span');
    for (const el of els) {
      const t = (el.textContent || '').trim();
      if (!t) continue;
      if (t.length < 2 || t.length > 80) continue;
      if (!/[A-Za-z]/.test(t)) continue;
      candidates.add(t);
      if (candidates.size >= 50) break;
    }
    // Teams web client doesn't reliably expose participant emails in DOM.
    return { participants: [...candidates], emails: {} };
  }

  // Zoom web (best-effort)
  if (url.includes('zoom.us')) {
    const candidates = new Set();
    const els = document.querySelectorAll('[aria-label] span, span');
    for (const el of els) {
      const t = (el.textContent || '').trim();
      if (!t) continue;
      if (t.length < 2 || t.length > 80) continue;
      if (!/[A-Za-z]/.test(t)) continue;
      candidates.add(t);
      if (candidates.size >= 50) break;
    }
    // Zoom web also doesn't reliably expose participant emails in DOM.
    return { participants: [...candidates], emails: {} };
  }

  return { participants: [], emails: {} };
}

// ───────────────── START CAPTURE ─────────────────
// streamId: optional tabCapture stream ID passed from background.js for reliable tab audio
async function startCapture(streamId) {
  if (isCapturing || (captureState !== WS_STATES.IDLE && captureState !== WS_STATES.CLOSED)) return;

  try {
    captureState = WS_STATES.CONNECTING;
    console.log('[SMA] 🎤 Starting capture... streamId:', streamId || 'none');
    recordedChunks = [];

    const platform = detectPlatform();
    chrome.runtime.sendMessage({ type: 'PLATFORM_DETECTED', platform });

    // ── 🎤 MIC (always) ──
    const micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

    // ── 🖥 TAB AUDIO ──
    // Prefer tabCapture stream ID (reliable, no UI dialog, captures all speakers).
    // Fall back to getDisplayMedia if no stream ID available.
    let tabAudioTracks = [];

    if (streamId) {
      try {
        const tabStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: 'tab',
              chromeMediaSourceId: streamId
            }
          },
          video: false
        });
        tabAudioTracks = tabStream.getAudioTracks();
        console.log('[SMA] ✅ Tab audio via tabCapture stream ID — tracks:', tabAudioTracks.length);
      } catch (e) {
        console.warn('[SMA] tabCapture stream failed, falling back to getDisplayMedia:', e.message);
      }
    }

    // Fallback: getDisplayMedia (user must select tab + enable "Share tab audio")
    if (!tabAudioTracks.length) {
      console.log('[SMA] Using getDisplayMedia fallback for tab audio');
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: { echoCancellation: false, noiseSuppression: false, sampleRate: 44100 }
      });

      tabAudioTracks = displayStream.getAudioTracks();

      if (!tabAudioTracks.length) {
        alert('⚠️ No tab audio detected!\n\nIn the Chrome share dialog:\n1. Select the correct tab\n2. Check "Share tab audio" at the bottom');
        micStream.getTracks().forEach(t => t.stop());
        return;
      }

      // Stop sharing video to reduce resource usage
      const videoTrack = displayStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => { console.warn('[SMA] Tab share ended'); stopCapture(); };
      }
    }

    // ── 🎙 Dual-Channel Independent Chunker Loop (Speaker Diarization) ──
    const recOpts = {};
    if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
      recOpts.mimeType = 'audio/webm;codecs=opus';
    }

    isCapturing = true;

    function setupTracker(streamToRecord, speakerName) {
      if (!streamToRecord || streamToRecord.getAudioTracks().length === 0) return;

      const wsUrl = `ws://127.0.0.1:8001/?speaker=${encodeURIComponent(speakerName)}`;
      const trackerWs = new WebSocket(wsUrl);
      const tracker = {
        speakerName,
        ws: trackerWs,
        state: WS_STATES.CONNECTING,
        stream: streamToRecord,
        chunkId: 0,
        activeRecorder: null,
        loopToken: 0,
        chunkMs: CHUNK_MS_DEFAULT,
        awaitingDone: false,
        drainTimer: null,
        controlRetryTimer: null,
        closed: false
      };

      function clearTrackerTimers() {
        if (tracker.drainTimer) {
          clearTimeout(tracker.drainTimer);
          tracker.drainTimer = null;
        }
        if (tracker.controlRetryTimer) {
          clearTimeout(tracker.controlRetryTimer);
          tracker.controlRetryTimer = null;
        }
      }

      function finalizeClosed() {
        if (tracker.closed) return;
        tracker.closed = true;
        clearTrackerTimers();
        if (tracker.activeRecorder && tracker.activeRecorder.state !== 'inactive') {
          try { tracker.activeRecorder.stop(); } catch (_) {}
        }
        if (tracker.stream) {
          try { tracker.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
        }
        tracker.activeRecorder = null;
        tracker.state = WS_STATES.CLOSED;
      }

      function sendControlWithRetry(payload, attempt = 0) {
        if (!tracker.ws || tracker.ws.readyState !== 1) return;
        try {
          tracker.ws.send(JSON.stringify(payload));
        } catch (e) {
          console.warn(`[SMA] control send failed (${speakerName})`, e);
        }
        if (payload.type === 'stop' && attempt < CONTROL_MAX_RETRIES && tracker.state === WS_STATES.DRAINING) {
          tracker.controlRetryTimer = setTimeout(() => {
            sendControlWithRetry(payload, attempt + 1);
          }, CONTROL_RETRY_DELAY_MS);
        }
      }

      async function recordOneChunk(localToken) {
        if (tracker.state !== WS_STATES.STREAMING || localToken !== tracker.loopToken) return;
        const chunkRecorder = new MediaRecorder(streamToRecord, recOpts);
        tracker.activeRecorder = chunkRecorder;
        tracker.chunkId += 1;
        const localChunkId = tracker.chunkId;

        await new Promise((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            resolve();
          };

          chunkRecorder.ondataavailable = async (e) => {
            if (tracker.state !== WS_STATES.STREAMING) return;
            if (e.data && e.data.size > 50 && tracker.ws && tracker.ws.readyState === 1) {
              try {
                tracker.ws.send(await e.data.arrayBuffer());
                console.log(`[SMA] 📦 chunk sent ${speakerName}#${localChunkId} (${e.data.size} bytes)`);
              } catch (sendErr) {
                console.warn(`[SMA] chunk send failed ${speakerName}#${localChunkId}`, sendErr);
              }
            }
          };

          chunkRecorder.onstop = () => {
            tracker.activeRecorder = null;
            settle();
          };
          chunkRecorder.onerror = () => {
            tracker.activeRecorder = null;
            settle();
          };

          chunkRecorder.start();
          const duration = tracker.chunkMs;
          setTimeout(() => {
            if (chunkRecorder.state !== 'inactive') {
              try { chunkRecorder.stop(); } catch (_) { settle(); }
            }
          }, duration);
        });
      }

      async function runRecorderLoop(localToken) {
        while (isCapturing && tracker.state === WS_STATES.STREAMING && localToken === tracker.loopToken) {
          await recordOneChunk(localToken);
        }
      }

      trackerWs.onopen = () => {
        if (tracker.state !== WS_STATES.CONNECTING) return;
        tracker.state = WS_STATES.STREAMING;
        if (captureState === WS_STATES.CONNECTING) captureState = WS_STATES.STREAMING;
        tracker.loopToken += 1;
        console.log(`[SMA] 🔗 WS connected for ${speakerName}`);
        runRecorderLoop(tracker.loopToken);
      };
      trackerWs.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'transcript') {
            chrome.runtime.sendMessage({ type: 'NEW_CAPTION', text: data.text });
          } else if (data.type === 'done') {
            if (tracker.state === WS_STATES.DRAINING) {
              clearTrackerTimers();
              if (tracker.ws && tracker.ws.readyState === 1) tracker.ws.close();
            }
          } else if (data.type === 'slow_down') {
            const enabled = !!data.enabled;
            tracker.chunkMs = enabled ? CHUNK_MS_SLOW : CHUNK_MS_DEFAULT;
          }
        } catch (e) {
          console.error('[WS parse error]', e);
        }
      };
      trackerWs.onerror = (e) => console.error(`[SMA] WS error (${speakerName})`, e);
      trackerWs.onclose = () => {
        console.log(`[SMA] 🔌 WS disconnected for ${speakerName}.`);
        finalizeClosed();
      };

      tracker.stop = () => {
          if (tracker.state === WS_STATES.CLOSED) return;
          tracker.state = WS_STATES.DRAINING;
          tracker.loopToken += 1;
          if (tracker.activeRecorder && tracker.activeRecorder.state !== 'inactive') {
            try { tracker.activeRecorder.stop(); } catch (_) {}
          }
          sendControlWithRetry({ type: 'stop' });
          tracker.drainTimer = setTimeout(() => {
            if (tracker.ws && tracker.ws.readyState <= 1) {
              try { tracker.ws.close(); } catch (_) {}
            }
          }, DRAIN_TIMEOUT_MS);
        };
      activeTrackers.push(tracker);
    }

    // Launch independent tracker for the User
    setupTracker(micStream, 'You');
    // Launch independent tracker for Other Participants
    if (tabAudioTracks.length > 0) {
      setupTracker(new MediaStream(tabAudioTracks), 'Other');
    }

    showIndicator(true);

  } catch (err) {
    captureState = WS_STATES.CLOSED;
    console.error('[SMA] Capture failed:', err);
    alert('❌ Audio capture failed: ' + err.message);
  }
}

// ───────────────── STOP ─────────────────
function stopCapture() {
  if (captureState === WS_STATES.CLOSED || captureState === WS_STATES.IDLE) return;
  isCapturing = false;
  captureState = WS_STATES.DRAINING;

  activeTrackers.forEach(t => t.stop());
  setTimeout(() => {
    captureState = WS_STATES.CLOSED;
    activeTrackers = [];
  }, DRAIN_TIMEOUT_MS + 500);

  showIndicator(false);

  console.log('[SMA] 🛑 Stopped');
}

// ───────────────── INDICATOR ─────────────────
function showIndicator(active) {
  let el = document.getElementById('sma-indicator');

  if (!el) {
    el = document.createElement('div');
    el.id = 'sma-indicator';
    el.style.cssText = `
      position: fixed;
      top: 10px;
      right: 10px;
      width: 14px;
      height: 14px;
      border-radius: 50%;
      z-index: 99999;
    `;
    document.body.appendChild(el);
  }

  el.style.background = active ? '#ef4444' : '#22c55e';
}

// ───────────────── MESSAGE ─────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'START_CAPTURE') {
    // Pass tabCapture stream ID (if provided by background) for reliable system audio
    startCapture(msg.streamId || null);
    sendResponse?.({ ok: true });
    return true;
  }
  if (msg.type === 'STOP_CAPTURE') {
    stopCapture();
    sendResponse?.({ ok: true });
    return true;
  }
  if (msg.type === 'GET_PARTICIPANTS') {
    // FIX: spread the result so res.participants = array, res.selfName = string, res.emails = {}
    const result = getParticipants();
    sendResponse?.({
      participants: result.participants || [],
      selfName: result.selfName || '',
      hostName: result.hostName || '',
      emails: result.emails || {}
    });
    return true;
  }
});

// ───────────────── AUTODETECT LIFECYCLE ─────────────────
let meetingEnded = false;

function sniffMeetingEnd() {
  if (meetingEnded) return;
  const url = window.location.href;
  let hasEnded = false;

  // Google Meet: "You left the meeting" or "Return to home screen"
  if (url.includes('meet.google.com')) {
    const textNodes = document.querySelectorAll('h1, h2, div');
    for (const el of textNodes) {
      const t = el.textContent || '';
      if (t.includes('You left the meeting') || t.includes('Return to home screen')) {
        hasEnded = true;
        break;
      }
    }
  }

  // Zoom: "Meeting has ended" or Zoom web client leave overlay
  else if (url.includes('zoom.us')) {
    const textNodes = document.querySelectorAll('h1, div, [class*="leave"], [class*="end"]');
    for (const el of textNodes) {
      const t = el.textContent || '';
      if (t.includes('Meeting has ended') || t.includes('You have left the meeting')) {
        hasEnded = true;
        break;
      }
    }
  }

  // MS Teams: "You're leaving the call"
  else if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) {
    const textNodes = document.querySelectorAll('h1, h2, div[data-tid]');
    for (const el of textNodes) {
      const t = el.textContent || '';
      if (t.includes("You've left the call") || t.includes('How was the call quality')) {
        hasEnded = true;
        break;
      }
    }
  }

  if (hasEnded) {
    meetingEnded = true;
    console.log('[SMA] 🛑 Automatically detected meeting end!');
    chrome.runtime.sendMessage({ type: 'MEETING_ENDED_AUTO' });
  }
}

// Check every 3 seconds
setInterval(sniffMeetingEnd, 3000);