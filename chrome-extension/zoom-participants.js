/**
 * Zoom Web Client — Zoom participants scraper (iframe-based, deterministic Phase 1)
 * Loaded only on https://*.zoom.us/* via manifest.json
 */
(function registerZoomParticipantScraper() {
  let lastKnownSelf = '';
  let lastKnownHost = '';

  // Known-good iframe-based strategy from zoom_parser_commands.txt,
  // but harden iframe selection to handle multiple iframes.
  function getZoomIframeDocs() {
    const iframes = [...document.querySelectorAll('iframe')];
    const docs = [];
    for (const iframe of iframes) {
      try {
        const doc = iframe?.contentWindow?.document;
        if (doc) docs.push(doc);
      } catch (_) {}
    }
    return docs;
  }

  function pickZoomParticipantsIframeDoc() {
    const docs = getZoomIframeDocs();

    // Debug: iframe/plural context visibility
    try {
      const iframeCount = document.querySelectorAll('iframe')?.length || 0;
      console.log('[SMA][Zoom][debug] iframes:', iframeCount, 'candidateDocs:', docs.length);
    } catch (_) {}

    // Prefer doc that actually contains participant list nodes.
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const hasList = !!doc?.querySelector?.('.participants-li');
      if (hasList) {
        console.log('[SMA][Zoom][debug] picked iframeDoc with .participants-li at index:', i);
        return doc;
      }
    }

    // Fallback: first iframe doc
    if (docs[0]) {
      console.log('[SMA][Zoom][debug] picked fallback iframeDoc index: 0');
    }
    return docs[0] || null;
  }

  function normalizeName(raw) {
    return (raw || '')
      .replace(/\(You\)/gi, '')
      .replace(/\(Me\)/gi, '')
      .replace(/\(Host\)/gi, '')
      .replace(/\(Co-host\)/gi, '')
      .replace(/\(Guest\)/gi, '')
      .replace(/'s\s+(iPhone|iPad|MacBook|PC|Desktop|Laptop|Android|Phone)/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function openParticipantsTab() {
    const iframeDoc = pickZoomParticipantsIframeDoc();
    if (!iframeDoc) return false;

    const participantBtn = [...iframeDoc.querySelectorAll('button')]
      .find(btn => {
        const aria = btn.getAttribute('aria-label')?.toLowerCase() || '';
        return aria.includes('participant');
      });

    const btnAria = participantBtn?.getAttribute?.('aria-label');
    console.log('[SMA][Zoom][debug] openParticipantsTab: found=', !!participantBtn, 'ariaLabel=', btnAria);

    if (!participantBtn) return false;

    // Verified-open: click, then confirm participant list nodes exist in the iframe doc.
    participantBtn.click();

    const maxVerifyAttempts = 6;
    const verifyDelayMs = 150;

    for (let i = 1; i <= maxVerifyAttempts; i++) {
      try {
        const count = iframeDoc.querySelectorAll?.('.participants-li')?.length || 0;
        console.log('[SMA][Zoom][debug] openParticipantsTab verify attempt', i, 'count=', count);

        if (count > 0) return true;
      } catch (_) {}

      await sleep(verifyDelayMs);
    }

    return false;
  }

  function closeParticipantsTab() {
    const iframeDoc = pickZoomParticipantsIframeDoc();
    if (!iframeDoc) return false;

    const closeBtn = [...iframeDoc.querySelectorAll('button')]
      .find(btn => {
        const aria = btn.getAttribute('aria-label')?.toLowerCase() || '';
        return aria === 'close';
      });

    console.log('[SMA][Zoom] closeParticipantsTab: found=', !!closeBtn, 'ariaLabel=', closeBtn?.getAttribute?.('aria-label'));
    closeBtn?.click();
    return !!closeBtn;
  }

  function parseParticipantsFromIframeDoc(iframeDoc) {
    if (!iframeDoc) return [];

    const rawEls = [...iframeDoc.querySelectorAll('.participants-li')];
    try {
      console.log('[SMA][Zoom][debug] parseParticipantsFromIframeDoc: .participants-li:', rawEls.length);
    } catch (_) {}

    const outByKey = new Map();

    for (const el of rawEls) {
      const aria = el.getAttribute('aria-label') || '';
      if (!aria) continue;

      const ariaLower = aria.toLowerCase();

      // Parse stable name similar to console snippet, but make it defensive.
      const cleanName = aria
        .split('(')[0]
        .split(',computer')[0]
        .trim();

      const normalizedKey = normalizeName(cleanName).toLowerCase();
      if (!normalizedKey) continue;

      const parsed = {
        raw: aria,
        name: cleanName,
        isHost: ariaLower.includes('host'),
        isMe: ariaLower.includes('me'),
        audioMuted: ariaLower.includes('audio muted'),
        videoOff: ariaLower.includes('video off')
      };

      // Dedupe within a single fetch:
      // if we already saw this person, prefer a record with more flags set.
      const existing = outByKey.get(normalizedKey);
      if (!existing) {
        outByKey.set(normalizedKey, parsed);
      } else {
        outByKey.set(normalizedKey, {
          ...existing,
          audioMuted: existing.audioMuted || parsed.audioMuted,
          videoOff: existing.videoOff || parsed.videoOff,
          isHost: existing.isHost || parsed.isHost,
          isMe: existing.isMe || parsed.isMe,
          raw: existing.raw || parsed.raw
        });
      }
    }

    return [...outByKey.values()];
  }

  // Deterministic Phase 1: open → wait/retry → parse from iframeDoc → close
  async function zoomGetParticipantsDeterministic({
    maxAttempts = 8,
    attemptDelayMs = 700,
    minExpectedParticipants = 1
  } = {}) {
    lastKnownSelf = '';
    lastKnownHost = '';

    const t0 = Date.now();
    console.log('[SMA][Zoom] zoomGetParticipantsDeterministic: starting...', {
      maxAttempts,
      attemptDelayMs,
      minExpectedParticipants
    });

    const openedHere = await openParticipantsTab();
    console.log('[SMA][Zoom][debug] openParticipantsTab result:', openedHere, 'elapsedMs:', Date.now() - t0);

    let lastParsed = [];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      console.log('[SMA][Zoom][debug] attempt', attempt, 'elapsedMs:', Date.now() - t0);

      const iframeDoc = pickZoomParticipantsIframeDoc();

      if (iframeDoc) {
        // Debug: confirm nodes exist before deep parse
        try {
          const quickCount = iframeDoc.querySelectorAll?.('.participants-li')?.length || 0;
          console.log('[SMA][Zoom][debug] attempt', attempt, 'quick .participants-li count:', quickCount);
        } catch (_) {}

        const parsed = parseParticipantsFromIframeDoc(iframeDoc);
        lastParsed = parsed;

        const parsedNames = parsed.map(p => p.name).filter(Boolean);
        console.log('[SMA][Zoom] parse attempt', attempt, {
          participantsLength: parsed.length,
          names: parsedNames.slice(0, 5),
          openedHere
        });

        if (parsed.length >= minExpectedParticipants) {
          const participantList = [];

          for (const p of parsed) {
            const clean = normalizeName(p.name);
            if (!clean) continue;

            if (p.isMe) lastKnownSelf = clean;
            if (p.isHost) lastKnownHost = clean;

            const obj = {
              name: clean,
              isHost: p.isHost,
              isSelf: p.isMe,
              platform: 'Zoom'
            };
            if (p.audioMuted !== undefined) obj.audioMuted = p.audioMuted;
            if (p.videoOff   !== undefined) obj.videoOff   = p.videoOff;
            participantList.push(obj);
          }

          console.log('[SMA][Zoom] zoomGetParticipantsDeterministic: returning', {
            participantsLength: participantList.length,
            participants: participantList.slice(0, 10)
          });

          return {
            participants: participantList,
            selfName: lastKnownSelf,
            hostName: lastKnownHost
          };
        }
      } else {
        console.log('[SMA][Zoom] parse attempt', attempt, { iframeDoc: 'null' });
      }

      await sleep(attemptDelayMs);
    }

    // After retries, return empty (no “garbage cleanup”; your console output was the truth)
    console.log('[SMA][Zoom] zoomGetParticipantsDeterministic: retries exhausted; returning empty. lastParsedLength=', lastParsed?.length);
    return {
      participants: [],
      selfName: lastKnownSelf,
      hostName: lastKnownHost
    };
  }

  // Expose global function expected by content.js
  window.__SMA_zoomGetParticipants = async function () {
    let openedHere = false;
    try {
      // Note: zoomGetParticipantsDeterministic already opens+parses.
      // This outer open call is preserved for minimal disruption, but we log it.
      openedHere = await openParticipantsTab();
      console.log('[SMA][Zoom][debug] __SMA_zoomGetParticipants outer open result:', openedHere);

      const result = await zoomGetParticipantsDeterministic();
      if (openedHere) closeParticipantsTab();
      return result;
    } catch (e) {
      console.warn('[SMA][Zoom] __SMA_zoomGetParticipants failed; best-effort close. error=', e);
      if (openedHere) {
        try { closeParticipantsTab(); } catch (_) {}
      }
      return { participants: [], selfName: lastKnownSelf, hostName: lastKnownHost };
    }
  };

  console.log('[SMA] ✅ Zoom participant scraper (deterministic iframe fetch) loaded');
})();
