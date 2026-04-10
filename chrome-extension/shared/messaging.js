(() => {
  const g = globalThis;
  g.SMA = g.SMA || {};

  const logger = g.SMA.logger || console;

  const SUPPORTED_URL_RE = /(meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com)/i;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isSupportedMeetingUrl(url = '') {
    return SUPPORTED_URL_RE.test(url);
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs?.[0] || null;
  }

  async function ensureContentScript(tabId, files = ['content.js']) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files });
      return true;
    } catch (e) {
      // This can fail on restricted pages or if already injected in some scenarios.
      logger.debug?.('ensureContentScript failed/ignored', e?.message || e);
      return false;
    }
  }

  async function sendTabMessage(tabId, message, { timeoutMs = 1500, retries = 2 } = {}) {
    let lastErr = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const resp = await new Promise((resolve, reject) => {
          let done = false;
          const t = setTimeout(() => {
            if (done) return;
            done = true;
            reject(new Error('timeout'));
          }, timeoutMs);

          chrome.tabs.sendMessage(tabId, message, (res) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            const err = chrome.runtime.lastError;
            if (err) {
              reject(new Error(err.message || 'sendMessage failed'));
              return;
            }
            resolve(res);
          });
        });

        return resp;
      } catch (e) {
        lastErr = e;
        // Common case: content script not ready yet. Small backoff.
        if (attempt < retries) await sleep(150 * (attempt + 1));
      }
    }

    throw lastErr || new Error('sendTabMessage failed');
  }

  g.SMA.messaging = {
    isSupportedMeetingUrl,
    getActiveTab,
    ensureContentScript,
    sendTabMessage
  };
})();

