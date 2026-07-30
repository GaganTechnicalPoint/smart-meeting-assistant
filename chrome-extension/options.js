// Smart Meeting Assistant Pro — Options Page v5.2 (Fixed: syntax, HTML match, test logic)

async function initOptions() {
  // Elements (with null checks)
  const endpointInput = document.getElementById('endpoint');
  const modelInput = document.getElementById('model');
  const portInput = document.getElementById('port');
  const saveBtn = document.getElementById('save-btn');
  const testBtn = document.getElementById('test-btn');
  const statusDiv = document.getElementById('status');
  const emailEnabled = document.getElementById('email-enabled');
  const emailAuto = document.getElementById('email-auto');
  const smtpUser = document.getElementById('smtp-user');
  const smtpPassword = document.getElementById('smtp-password');
  const smtpHost = document.getElementById('smtp-host');
  const smtpPort = document.getElementById('smtp-port');
  const hostEmail = document.getElementById('host-email');
  const autoAssign = document.getElementById('auto-assign');
  const showConfidence = document.getElementById('show-confidence');
  const emailDirFile = document.getElementById('email-directory-file');
  const clearEmailDirBtn = document.getElementById('clear-email-directory');

  if (!endpointInput || !saveBtn || !testBtn || !statusDiv) {
    console.error('[SMA Options] Missing DOM elements');
    return;
  }

  function showStatus(msg, type = 'info') {
    statusDiv.textContent = msg;
    statusDiv.className = `status ${type}`;
    statusDiv.classList.remove('hidden');
    setTimeout(() => statusDiv.classList.add('hidden'), 5000);
  }

  // Load saved config
  try {
    const result = await chrome.storage.sync.get([
      'llmConfig', 'emailConfig', 'assignConfig', 'emailDirectory'
    ]);
    const config = result.llmConfig || {
      apiBase: 'http://localhost:8000',
      model: 'Qwen3-8B-Q4_K_M',
      port: '8080'
    };
    const emailCfg = result.emailConfig || {
      enabled: false,
      autoSend: false,
      smtpUser: '',
      smtpPassword: '',
      smtpHost: 'smtp.gmail.com',
      smtpPort: '587',
      hostEmail: ''
    };
    const assignCfg = result.assignConfig || {
      enabled: true,
      showConfidence: true
    };

    endpointInput.value = config.apiBase || 'http://localhost:8000';
    modelInput.value = config.model || 'Qwen3-8B-Q4_K_M';
    if (portInput) portInput.value = config.port || '8080';

    if (emailEnabled) emailEnabled.checked = !!emailCfg.enabled;
    if (emailAuto) emailAuto.checked = !!emailCfg.autoSend;
    if (smtpUser) smtpUser.value = emailCfg.smtpUser || '';
    if (smtpPassword) smtpPassword.value = emailCfg.smtpPassword || '';
    if (smtpHost) smtpHost.value = emailCfg.smtpHost || 'smtp.gmail.com';
    if (smtpPort) smtpPort.value = emailCfg.smtpPort || '587';
    if (hostEmail) hostEmail.value = emailCfg.hostEmail || '';

    if (autoAssign) autoAssign.checked = assignCfg.enabled !== false;
    if (showConfidence) showConfidence.checked = assignCfg.showConfidence !== false;

    const count = Object.keys(result.emailDirectory || {}).length;
    const hint = document.getElementById('email-directory-hint');
    if (hint && count) hint.innerHTML = `Directory loaded: <strong>${count}</strong> entries.`;
  } catch (err) {
    showStatus('❌ Load failed', 'error');
    console.error('[SMA Options] Load error:', err);
  }

  // Save all settings
  saveBtn.addEventListener('click', async () => {
    try {
      const newLLM = {
        apiBase: endpointInput.value.trim() || 'http://localhost:8000',
        model: modelInput.value.trim() || 'Qwen3-8B-Q4_K_M',
        port: portInput?.value.trim() || '8080'
      };
      const newEmail = {
        enabled: !!emailEnabled?.checked,
        autoSend: !!emailAuto?.checked,
        smtpUser: smtpUser?.value.trim() || '',
        smtpPassword: smtpPassword?.value.trim() || '',
        smtpHost: smtpHost?.value.trim() || 'smtp.gmail.com',
        smtpPort: smtpPort?.value.trim() || '587',
        hostEmail: hostEmail?.value.trim() || ''
      };
      const newAssign = {
        enabled: autoAssign?.checked !== false,
        showConfidence: showConfidence?.checked !== false
      };

      await chrome.storage.sync.set({
        llmConfig: newLLM,
        emailConfig: newEmail,
        assignConfig: newAssign
      });

      // Notify background/popup
      chrome.runtime.sendMessage({ type: 'UPDATE_LLM_CONFIG', config: newLLM });

      showStatus('✅ All settings saved!', 'success');
    } catch (err) {
      showStatus('❌ Save failed. Check console.', 'error');
      console.error('[SMA Options] Save error:', err);
    }
  });

  // Test API connection
  testBtn.addEventListener('click', async () => {
    const apiBase = endpointInput.value.trim();
    if (!apiBase.match(/^http:\/\/localhost:\d+/)) {
      showStatus('❌ Use http://localhost:PORT (app.py)', 'error');
      return;
    }

    const cleanBase = apiBase.replace(/\/+$/, '');

    testBtn.disabled = true;
    testBtn.textContent = '🔌 Testing…';

    try {
      const resp = await fetch(`${cleanBase}/process`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript: 'Test: Alice owns Q3 report. Bob: design review Friday.'
        })
      });

      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

      const data = await resp.json();
      if (data.error) throw new Error(data.error);

      showStatus(
        `✅ API OK! Model: ${data.model || modelInput.value}. Tasks: ${data.tasks?.length || 0}`,
        'success'
      );
    } catch (err) {
      showStatus(`❌ ${err.message}. Run app.py?`, 'error');
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = '🔌 Test API';
    }
  });

  function normalizeNameKey(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseEmailDirectory(text) {
    const lines = String(text || '')
      .split(/\r?\n/g)
      .map((l) => l.trim())
      .filter(Boolean);

    if (!lines.length) return {};

    const directory = {};
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Skip header-like rows
      if (i === 0 && /name/i.test(line) && /email/i.test(line)) continue;

      const parts = line.split(/[,\t;]/g).map((p) => p.trim()).filter(Boolean);
      if (parts.length < 2) continue;

      const name = parts[0];
      const email = parts[1];
      if (!name || !email || !email.includes('@')) continue;

      directory[normalizeNameKey(name)] = email;
    }

    return directory;
  }

  emailDirFile?.addEventListener('change', async () => {
    const file = emailDirFile.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const directory = parseEmailDirectory(text);
      await chrome.storage.sync.set({ emailDirectory: directory });

      const count = Object.keys(directory).length;
      showStatus(`✅ Email directory loaded: ${count} entries`, 'success');
    } catch (e) {
      showStatus(`❌ Failed to read file: ${e.message}`, 'error');
    } finally {
      emailDirFile.value = '';
    }
  });

  clearEmailDirBtn?.addEventListener('click', async () => {
    await chrome.storage.sync.set({ emailDirectory: {} });
    showStatus('✅ Email directory cleared', 'success');
  });

};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initOptions);
} else {
  initOptions();
}
