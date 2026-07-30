(function() {
  if (window.__SMA_CONTENT_JS_INJECTED) return;
  window.__SMA_CONTENT_JS_INJECTED = true;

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

  function detectPlatform() {
    const url = window.location.href;

    if (url.includes('meet.google.com')) return 'Google Meet';
    if (url.includes('zoom.us')) return 'Zoom';
    if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) return 'Microsoft Teams';

    return 'Unknown';
  }

  // ── REAL MEETING DETECTION (not just URL presence) ──
  // The old approach fired PLATFORM_DETECTED the instant any meet.google.com/* page
  // loaded — including the home screen and pre-join lobby — because detectPlatform()
  // only inspects the URL, which is identical in lobby vs active-call.
  //
  // Fix: poll for DOM signals that confirm the user is actually inside an active call
  // before sending PLATFORM_DETECTED. Only fire once per content-script lifetime.
  function isInActiveMeetingDOM() {
    const url = window.location.href;

    if (url.includes('meet.google.com')) {
      // In-call: Google Meet renders participant tiles with data-participant-id.
      // The pre-join lobby and home screen never render these.
      return document.querySelector('[data-participant-id]') !== null;
    }

    if (url.includes('zoom.us')) {
      // Zoom web client renders the main meeting container once inside the call.
      return document.querySelector('.meeting-app, #wc-container-right, .video-avatar-container') !== null;
    }

    if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) {
      // Teams renders the call stage once the user is in a meeting.
      return document.querySelector('[data-tid="calling-screen"], .ts-calling-screen, [class*="calling-screen"]') !== null;
    }

    return false;
  }

  let _platformDetectedSent = false;
  function tryFirePlatformDetected() {
    if (_platformDetectedSent) return;
    const platform = detectPlatform();
    if (platform === 'Unknown') return; // not a meeting URL at all
    if (!isInActiveMeetingDOM()) return; // lobby / home screen — not yet in call

    _platformDetectedSent = true;
    console.log('[SMA] ✅ Active meeting DOM confirmed — firing PLATFORM_DETECTED:', platform);
    chrome.runtime.sendMessage({ type: 'PLATFORM_DETECTED', platform });
  }

  // Check immediately (handles hard-navigate directly into a call)
  tryFirePlatformDetected();

  // Poll until confirmed — Google Meet is a SPA, the call UI may render after load
  const _platformPollInterval = setInterval(() => {
    if (_platformDetectedSent) {
      clearInterval(_platformPollInterval);
      return;
    }
    tryFirePlatformDetected();
  }, 1500);

  // Stop polling after 5 minutes to avoid running forever on lobby/home pages
  setTimeout(() => clearInterval(_platformPollInterval), 300000);

  function getParticipants() {
    const url = window.location.href;

    // Google Meet — dedicated scraper (google_meet_participants.js)
    if (url.includes('meet.google.com')) {
      if (typeof window.__SMA_meetGetParticipants === 'function') {
        return window.__SMA_meetGetParticipants();
      }
      return { participants: [], emails: {}, selfName: '', hostName: '' };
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

    // Zoom web — dedicated scraper (zoom-participants.js); do not touch Meet block above.
    if (url.includes('zoom.us')) {
      if (typeof window.__SMA_zoomGetParticipants === 'function') {
        return window.__SMA_zoomGetParticipants();
      }
      return { participants: [], emails: {}, selfName: '', hostName: '' };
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
      meetingEnded = false;  // Reset so sniffMeetingEnd works for new meetings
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

  // ───────────────── PiP/PRESENTING REMINDER UI ─────────────────
  let hasShownPipToast = false;
  function sniffMeetUI() {
    if (hasShownPipToast) return;
    const url = window.location.href;
    if (!url.includes('meet.google.com')) return;
    
    // Look for "You are presenting" or "Someone is presenting"
    const textNodes = document.querySelectorAll('h1, h2, div');
    let isPresenting = false;
    for (const el of textNodes) {
      const t = el.textContent || '';
      if (t.includes('You are presenting') || t.includes('is presenting')) {
        isPresenting = true;
        break;
      }
    }

    if (isPresenting) {
      const parts = getParticipants();
      if (parts.participants.length < 3) {
        hasShownPipToast = true;
        showToastNotification("SMA Reminder: Open the 'People' sidebar briefly to capture all participants before entering PiP.");
      }
    }
  }
  setInterval(sniffMeetUI, 5000);

  function showToastNotification(message) {
    const el = document.createElement('div');
    el.style.cssText = `
      position: fixed;
      bottom: 80px;
      left: 50%;
      transform: translateX(-50%);
      background: rgba(0,0,0,0.85);
      color: white;
      padding: 12px 24px;
      border-radius: 8px;
      z-index: 999999;
      font-family: sans-serif;
      font-size: 14px;
      pointer-events: none;
      box-shadow: 0 4px 6px rgba(0,0,0,0.1);
      transition: opacity 0.5s ease;
    `;
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 500);
    }, 10000);
  }
})();