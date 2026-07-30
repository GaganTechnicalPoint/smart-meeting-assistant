/**
 * Google Meet — Robust Participant Scraper via MutationObserver
 * Loaded only on https://meet.google.com/* via manifest.json
 */
(function registerMeetParticipantScraper() {
  // Global aggregate of all participants seen in this meeting session
  const meetSpeakersData = new Map(); // name -> { email, isHost, isSelf }
  let lastKnownSelf = '';
  let lastKnownHost = '';

  //  Extremely strict blocklist of Google Meet UI strings which will prevent the garbage values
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

    // Fix "NameName" duplication caused by nested spans in Google Meet DOM....prevents repeating the name of partcipants
    if (t.length >= 4 && t.length <= 120 && t.length % 2 === 0) {
      const half = t.length / 2;
      if (t.slice(0, half) === t.slice(half)) t = t.slice(0, half).trim();
    }
    return t;
  }

  function isLikelyPersonName(t) {
    if (!t) return false;
    if (t.length < 2 || t.length > 60) return false;

    const lower = t.toLowerCase();

    // Block exact Match against known UI strings
    if (MEET_UI_GARBAGE.has(lower)) return false;

    // Block if it starts with known action verbs--- which will shorten our list even more
    if (/^(turn |share |send |leave |end |raise |lower |stop |start |present|admit |deny |remove |ask |apply |change |open |close |back$|search|cancel|mute|unmute)/i.test(t)) return false;

    // Block icon-like material tokens
    if (/^(more_vert|zoom_in|open_in_new|open_in_full|keep(_outline)?|mic_none|mic_off|mic|volume_off|volume_up|arrow_back|close|send|person_add|devices|videocam|videocam_off|present_to_all|pan_tool|call_end|push_pin|screen_share)$/i.test(t)) return false;

    // Block if no letters
    if (!/[A-Za-z]/.test(t)) return false;
    if (t.includes('@')) return false;
    if (/^\d+$/.test(t)) return false;

    // Block if too many words (real names are typically 1-4 words)
    if (t.split(' ').length > 5) return false;

    // Must start with a letter and end with a letter/digit
    if (!/^[A-Za-z]/.test(t)) return false;
    if (!/[A-Za-z0-9]$/.test(t)) return false;

    const commonUI = /^(contributors|viewers only|in this call|people|chat|activities|information|details|settings|you|host|recording|captions|presenting)$/i;
    if (commonUI.test(t)) return false;

    return true;
  }

  function processParticipantElement(el) {
    if (!el) return;

    // Phase A fix: try .zWGUib first — verified working in current Meet DOM.
    // .Ncfvpd is kept as a fallback in case of Meet UI version variation.
    const nameEl = el.querySelector?.('.zWGUib') ||
                   el.querySelector?.('[data-self-name]') ||
                   el.querySelector?.('.Ncfvpd, .XEjs1a, .Kk7lMc, .p2HN1c, .ZjFb7c') ||
                   (el.className?.match?.(/(zWGUib|Ncfvpd|XEjs1a|Kk7lMc|p2HN1c|ZjFb7c)/) ? el : null);

    // Attempt hovering card parsing
    let email = null;
    const hoverId = el.getAttribute?.('data-hovercard-id') || el.querySelector?.('[data-hovercard-id]')?.getAttribute('data-hovercard-id');
    if (hoverId && hoverId.includes('@')) {
      email = hoverId;
    }

    const raw = nameEl ? nameEl.textContent.trim() : (el.textContent || '').trim();
    if (!raw) return;

    const isYou = raw.includes('(You)');
    // Phase A fix: Google Meet DOM shows 'Meeting host' as body text in the listitem element
    // (separate from the name span). We must check the full element text, not just the name
    // element text (raw), which never contains '(Host)' on real Google Meet.
    // Old string checks kept as safe fallbacks for older Meet versions or other edge cases.
    const elFullText = (el.innerText || el.textContent || '');
    const isHost = elFullText.includes('Meeting host') ||
                   raw.includes('(Host)') || raw.includes('(Organiser)') || raw.includes('(Organizer)');
    const clean = normalizeName(raw);

    if (!clean || !isLikelyPersonName(clean)) return;

    if (isYou) lastKnownSelf = clean;
    if (isHost) lastKnownHost = clean;

    const existing = meetSpeakersData.get(clean) || { email: null, isHost: false, isSelf: false };
    meetSpeakersData.set(clean, {
      email: email || existing.email,
      isHost: isHost || existing.isHost,
      isSelf: isYou || existing.isSelf
    });
  }

  function fullPageSweep() {
    // Traverse standard data-participant-id tiles + PiP/mini-tile overlays
    document.querySelectorAll('[data-participant-id], .zWGUib, .XEjs1a, .ZjFb7c').forEach(processParticipantElement);

    // Traverse the sidebar people list
    document.querySelectorAll('div[role="listitem"]').forEach(processParticipantElement);
  }

  // 1. Initial Page Sweep whenever this script starts
  fullPageSweep();

  // 2. MutationObserver to aggressively track participants as the DOM changes
  const observer = new MutationObserver((mutations) => {
    let triggered = false;
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        mutation.addedNodes.forEach(node => {
          if (node.nodeType === 1) { // ELEMENT_NODE
            if (node.hasAttribute && node.hasAttribute('data-participant-id')) {
              processParticipantElement(node);
              triggered = true;
            } else if (node.querySelectorAll) {
              const matches = node.querySelectorAll('[data-participant-id], div[role="listitem"], .zWGUib, .XEjs1a, .ZjFb7c');
              if (matches.length > 0) {
                matches.forEach(processParticipantElement);
                triggered = true;
              }
            }
          }
        });
      } else if (mutation.type === 'characterData') {
        // If a text node changes inside a potential name wrapper
        const parent = mutation.target.parentElement;
        if (parent && (parent.className?.match?.(/(Ncfvpd|zWGUib|XEjs1a|Kk7lMc|p2HN1c|ZjFb7c)/) || parent.closest('[data-participant-id]'))) {
          processParticipantElement(parent.closest('[data-participant-id]') || parent);
          triggered = true;
        }
      }
    }
  });

  // Observe the entire body for deep node additions (Google Meet uses #jscontroller as well, but body is foolproof)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true
  });

  // Expose the global function returning the local Map
  window.__SMA_meetGetParticipants = function () {
    // In case the observer missed some edge-case updates, run a quick sweep before returning
    fullPageSweep();

    const participantList = [];

    for (const [name, info] of meetSpeakersData.entries()) {
      const obj = {
        name,
        isHost: info.isHost,
        isSelf: info.isSelf,
        platform: 'Google Meet'
      };
      if (info.email) obj.email = info.email;
      participantList.push(obj);
    }

    return {
      participants: participantList,
      selfName: lastKnownSelf,
      hostName: lastKnownHost
    };
  };

})();
