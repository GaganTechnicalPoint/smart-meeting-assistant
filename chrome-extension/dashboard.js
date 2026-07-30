// Dashboard JavaScript - Smart Meeting Assistant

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

// Dashboard state
const state = {
  currentView: 'overview',
  currentDateRange: 'week',
  allMeetings: [],
  currentMeeting: null,
  refreshInterval: null,
  charts: {},
  isLoading: false,
  searchTerm: '',
  platformFilter: 'all'
};

function escapeHTML(str) {
  return String(str || '').replace(/[&<>"']/g, match => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[match]);
}

// ─── Phase A: Participant Normalization Helpers ───────────────────────────────
// Strict normalization only: lowercase, trim, remove role suffixes, collapse spaces.
// NO fuzzy matching. Returns { name (original), key (for matching), email }.
// Returns null when the participant value is empty or unusable.
function _normalizeParticipant(p) {
  if (!p) return null;
  const rawName = typeof p === 'string' ? p : (p.name || '');
  if (!rawName.trim()) return null;
  const email = (typeof p === 'object' && p.email) ? p.email : null;
  // Phase C: pass through isHost/isSelf from Phase B storage objects.
  // For legacy meetings (plain strings or objects without these fields) they default to false.
  const isHost = typeof p === 'object' && p.isHost === true;
  const isSelf = typeof p === 'object' && p.isSelf === true;
  const key = rawName
    .replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return { name: rawName, key: key || rawName.toLowerCase().trim(), email, isHost, isSelf };
}

// Normalize a meeting's participants at runtime — does NOT mutate chrome.storage.
// After this, meeting.participants is always an array of { name, key, email }.
function _normalizeMeeting(m) {
  if (!m || typeof m !== 'object') return m;
  const rawParticipants = Array.isArray(m.participants) ? m.participants : [];
  return { ...m, participants: rawParticipants.map(_normalizeParticipant).filter(Boolean) };
}
// ─────────────────────────────────────────────────────────────────────────────

// Simple wrapper for chrome.storage with fallback
const storage = {
  get: async (keys) => {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      return await chrome.storage.local.get(keys);
    }
    // Fallback for direct browser testing without extension context
    log.warn('[Dashboard] Chrome storage not available via extension API.');
    return {};
  },
  set: async (obj) => {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      return await chrome.storage.local.set(obj);
    }
  },
  remove: async (keys) => {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      return await chrome.storage.local.remove(keys);
    }
  }
};

async function bootstrap() {
  log('[Dashboard] Bootstrapping...');
  document.body.classList.add('dashboard-loaded');
  showLoadingSpinner(true);
  try {
    await initDashboard();
    log('[Dashboard] Initialization complete');
  } catch (e) {
    log.error('[Dashboard] Initialization error:', e);
    showError('Failed to initialize dashboard');
  } finally {
    showLoadingSpinner(false);
  }
}

// Ensure execution regardless of script load timing
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}

// Loading spinner util
function showLoadingSpinner(show) {
  let spinner = document.getElementById('dashboard-loading');
  if (show) {
    if (!spinner) {
      spinner = document.createElement('div');
      spinner.id = 'dashboard-loading';
      spinner.innerHTML = '<div class="loading-spinner"></div>';
      spinner.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.5);z-index:9999;display:flex;align-items:center;justify-content:center';
      document.body.appendChild(spinner);
    }
  } else if (spinner) {
    spinner.remove();
  }
}

function showError(message) {
  const errorEl = document.createElement('div');
  errorEl.className = 'toast-notification toast-error';
  errorEl.textContent = message;
  errorEl.style.cssText = 'position: fixed; top: 20px; left: 50%; transform: translateX(-50%); z-index: 9999;';
  document.body.appendChild(errorEl);
  setTimeout(() => errorEl.remove(), 5000);
}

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

  setTimeout(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateX(-50%) translateY(0)';
  }, 50);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(50px)';
    setTimeout(() => toast.remove(), 400);
  }, 4000);
}

async function initDashboard() {
  try {
    log('[Dashboard] Initializing...');
    
    setupNavigation();
    setupDateRangeSelector();
    setupSearchAndFilters();
    setupRefreshButton();
    setupStorageSettings();
    setupBackToPopup();
    setupModal();
    setupMenuToggle();
    await initCharts();
    await loadDashboardData();
    startAutoRefresh();
    
    updateLastUpdated();
    
    // Set initial active states
    document.querySelector('.nav-item[data-view="overview"]')?.classList.add('active');
    document.getElementById('view-overview')?.classList.add('active');
    
    log('[Dashboard] All systems nominal');
  } catch (error) {
    log.error('[Dashboard] initDashboard failed:', error);
    showError(`Dashboard init failed: ${error.message}`);
  }
}

function setupMenuToggle() {
  const toggle = document.getElementById('menu-toggle');
  const sidebar = document.getElementById('sidebar');
  
  toggle?.addEventListener('click', () => {
    if (window.innerWidth <= 768) {
      sidebar?.classList.toggle('sidebar-mobile-open');
    } else {
      sidebar?.classList.toggle('collapsed');
    }
  });
}

function initCharts() {
  return new Promise((resolve) => {
    function configureChartJS() {
      if (typeof Chart !== 'undefined') {
        Chart.defaults.color = '#94a3b8';
        Chart.defaults.borderColor = 'rgba(255, 255, 255, 0.08)';
        Chart.defaults.font.family = "'Inter', sans-serif";
        log('[Dashboard] Chart.js configured');
        resolve(true);
      }
    }
    
    // First try: if already loaded
    if (typeof Chart !== 'undefined') {
      configureChartJS();
      return;
    }
    
    // Second try: load dynamically
    log('[Dashboard] Chart.js not loaded, loading dynamically...');
    const script = document.createElement('script');
    script.src = 'chart.umd.min.js';
    script.onload = () => {
      log('[Dashboard] Chart.js loaded dynamically');
      configureChartJS();
      // After loading, trigger a re-render to show any pending state.charts
      renderAnalytics();
    };
    script.onerror = () => {
      log.warn('[Dashboard] Failed to load Chart.js, state.charts will be disabled');
      resolve(false);
    };
    document.head.appendChild(script);
  });
}

function setupNavigation() {
  const navItems = document.querySelectorAll('.nav-item[data-view]');
  log('[Dashboard] Found nav items:', navItems.length);
  
  navItems.forEach((btn, index) => {
    log('[Dashboard] Setting up nav item:', index, btn.dataset.view);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const view = btn.dataset.view;
      log('[Dashboard] Nav clicked:', view);
      switchView(view);
    });
  });
}

function switchView(view) {
  state.currentView = view;
  
  document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  
  document.querySelectorAll('.view').forEach(v => {
    v.classList.remove('active');
  });
  
  const viewEl = document.getElementById(`view-${view}`);
  if (viewEl) {
    viewEl.classList.add('active');
  }
  
  const titleEl = document.getElementById('view-title');
  if (titleEl) {
    titleEl.textContent = view.charAt(0).toUpperCase() + view.slice(1);
  }
  
  log('[Dashboard] Switched to view:', view);
}

function setupDateRangeSelector() {
  const dateBtns = document.querySelectorAll('.date-btn');
  log('[Dashboard] Found date buttons:', dateBtns.length);
  
  dateBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      log('[Dashboard] Date range clicked:', btn.dataset.range);
      document.querySelectorAll('.date-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.currentDateRange = btn.dataset.range;
      filterAndRenderData();
    });
  });
}

function setupSearchAndFilters() {
  const searchInput = document.getElementById('meeting-search');
  const platformFilter = document.getElementById('platform-filter');
  const exportBtn = document.getElementById('export-meetings');
  const clearSearchBtn = document.getElementById('clear-search');
  
  if (searchInput) {
    searchInput.addEventListener('input', debounce(filterAndRenderData, 300));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        searchInput.value = '';
        filterAndRenderData();
      }
    });
  }
  
  if (platformFilter) {
    platformFilter.addEventListener('change', filterAndRenderData);
  }
  
if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      filterAndRenderData();
    });
  }
  
  if (exportBtn) {
    exportBtn.addEventListener('click', exportMeetingsToCSV);
  }
}

function setupRefreshButton() {
  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      refreshBtn.classList.add('loading');
      await loadDashboardData();
      updateLastUpdated();
      setTimeout(() => refreshBtn.classList.remove('loading'), 500);
    });
  }
}

function setupStorageSettings() {
  const refreshIntervalEl = document.getElementById('refresh-interval');
  const clearDataBtn = document.getElementById('clear-old-data');
  
  if (refreshIntervalEl) {
    refreshIntervalEl.addEventListener('change', () => {
      startAutoRefresh();
    });
  }
  
  if (clearDataBtn) {
    clearDataBtn.addEventListener('click', clearOldData);
  }
  
  updateStorageInfo();
}

function setupBackToPopup() {
  const backBtn = document.getElementById('back-to-popup');
  if (backBtn) {
    backBtn.addEventListener('click', () => {
      if (typeof chrome !== 'undefined' && chrome.tabs) {
        chrome.tabs.getCurrent((tab) => {
          if (tab && tab.id) {
            chrome.tabs.remove(tab.id);
          } else {
            window.close();
          }
        });
      } else {
        window.close();
      }
    });
  }
}

function setupModal() {
  const modal = document.getElementById('meeting-modal');
  const closeBtn = document.getElementById('modal-close');
  const backdrop = modal?.querySelector('.modal-backdrop');
  
  closeBtn?.addEventListener('click', closeModal);
  backdrop?.addEventListener('click', closeModal);
  
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });
  
  document.getElementById('modal-export')?.addEventListener('click', exportCurrentMeeting);
  document.getElementById('modal-resend-email')?.addEventListener('click', resendFollowup);
}

function openMeetingModal(meeting) {
  const modal = document.getElementById('meeting-modal');
  if (!modal) return;
  
  document.getElementById('modal-meeting-title').textContent = meeting.platform || 'Meeting';
  document.getElementById('modal-meeting-date').textContent = new Date(meeting.startTime || 0).toLocaleString();
  document.getElementById('modal-duration').textContent = `${meeting.durationMinutes || 0}m`;
  document.getElementById('modal-tasks-count').textContent = meeting.rawTasks?.length || 0;
  document.getElementById('modal-decisions-count').textContent = meeting.decisions?.length || 0;
  document.getElementById('modal-participants-count').textContent = meeting.participants?.length || 0;
  
  const summaryEl = document.getElementById('modal-summary');
  summaryEl.textContent = meeting.summary || 'No summary available';
  summaryEl.style.color = meeting.summary ? '#e2e8f0' : '#64748b';
  
  const participantsEl = document.getElementById('modal-participants');
  if (participantsEl) {
    if (meeting.participants?.length) {
      participantsEl.innerHTML = meeting.participants.map(p => {
        const name = typeof p === 'string' ? p : (p.name || 'Unknown');
        const isHost = typeof p === 'object' && p.isHost ? ' <span title="Host">👑</span>' : '';
        const isSelf = typeof p === 'object' && p.isSelf ? ' <span class="badge self-badge" style="margin-left: 4px;">You</span>' : '';
        // Using existing modal-tag styling for consistency, and appending badges
        return `<span class="modal-tag" style="display: inline-flex; align-items: center; gap: 4px;">${escapeHTML(name)}${isHost}${isSelf}</span>`;
      }).join('');
    } else {
      participantsEl.innerHTML = '<p class="modal-text">No participants data</p>';
    }
  }
  
  const tasksEl = document.getElementById('modal-tasks');
  if (meeting.rawTasks?.length) {
    tasksEl.innerHTML = meeting.rawTasks.map(t => {
      const taskText = escapeHTML(t.task || t.description || 'Untitled');
      const assignee = t.assigned_to || t.who;
      const assigneeHtml = assignee ? ` <span class="badge assignee-badge" style="background: var(--surface-3); color: var(--text-secondary); margin-left: 8px;">👤 ${escapeHTML(assignee)}</span>` : '';
      return `
      <div class="modal-list-item">
        <span class="bullet">•</span>
        <span style="display: inline-flex; align-items: center;">${taskText}${assigneeHtml}</span>
      </div>
      `;
    }).join('');
  } else {
    tasksEl.innerHTML = '<p class="modal-text">No action items</p>';
  }
  
  const decisionsEl = document.getElementById('modal-decisions');
  if (meeting.decisions?.length) {
    decisionsEl.innerHTML = meeting.decisions.map(d => `
      <div class="modal-list-item">
        <span class="bullet">🎯</span>
        <span>${escapeHTML(d)}</span>
      </div>
    `).join('');
  } else {
    decisionsEl.innerHTML = '<p class="modal-text">No decisions recorded</p>';
  }
  
  const topicsEl = document.getElementById('modal-topics');
  if (meeting.keyTopics?.length) {
    topicsEl.innerHTML = meeting.keyTopics.map(t => `
      <span class="modal-tag">${escapeHTML(typeof t === 'string' ? t : t.topic || t)}</span>
    `).join('');
  } else {
    topicsEl.innerHTML = '<p class="modal-text">No topics captured</p>';
  }
  
  const nextstepsEl = document.getElementById('modal-nextsteps');
  if (meeting.nextSteps?.length) {
    nextstepsEl.innerHTML = meeting.nextSteps.map(s => `
      <div class="modal-list-item">
        <span class="bullet">🚀</span>
        <span>${escapeHTML(s)}</span>
      </div>
    `).join('');
  } else {
    nextstepsEl.innerHTML = '<p class="modal-text">No next steps recorded</p>';
  }
  
  state.currentMeeting = meeting;
  modal.classList.remove('hidden');
}

function closeModal() {
  const modal = document.getElementById('meeting-modal');
  if (modal) {
    modal.classList.add('hidden');
    state.currentMeeting = null;
  }
}

function exportCurrentMeeting() {
  if (!state.currentMeeting) return;
  
  const data = {
    platform: state.currentMeeting.platform,
    date: new Date(state.currentMeeting.startTime || 0).toLocaleString(),
    duration: `${state.currentMeeting.durationMinutes || 0} minutes`,
    summary: state.currentMeeting.summary || '',
    tasks: state.currentMeeting.rawTasks || [],
    decisions: state.currentMeeting.decisions || [],
    nextSteps: state.currentMeeting.nextSteps || [],
    topics: state.currentMeeting.keyTopics || [],
    // FIX: participants was missing from export — the archived record has them
    participants: (state.currentMeeting.participants || []).map(p =>
      typeof p === 'string' ? { name: p, email: null } : p
    )
  };
  
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `meeting_${state.currentMeeting.id || Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function resendFollowup() {
  if (!state.currentMeeting) {
    showError('No meeting selected');
    return;
  }

  // FIX(E): pass the archived meeting's ID so background.js can look up its
  // participants from the meetings archive instead of the already-deleted live key.
  chrome.runtime.sendMessage({ type: 'SEND_FOLLOWUP_NOW', meetingId: state.currentMeeting.id }, (res) => {
    if (chrome.runtime.lastError) {
      showError('Background unavailable: ' + chrome.runtime.lastError.message);
      return;
    }
    const toastClass = res?.ok ? 'toast-success' : 'toast-error';
    const toastText = res?.ok ? '✅ Follow-up sent!' : `❌ ${res?.error || 'Failed to send'}`;
    const toast = document.createElement('div');
    toast.className = `toast-notification ${toastClass}`;
    toast.textContent = toastText;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 4000);
  });
}

// Removed mock data injections to enforce real environment data bindings.

async function loadDashboardData() {
  if (state.isLoading) return;
  
  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) refreshBtn.classList.add('loading');
  
  try {
    state.isLoading = true;
    log('[Dashboard] Loading data from storage...');
    
    // Add timeout to storage ops
    const data = await Promise.race([
      storage.get(['meetings', 'meetingData', 'participants', 'taskOverrides']),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Storage timeout')), 5000))
    ]);
    
    state.taskOverrides = data.taskOverrides || {};
    const meetings = Object.values(data.meetings || {});
    
    if (data.meetingData && data.meetingData.startTime) {
      const activeMeeting = {
        ...data.meetingData,
        id: data.meetingData.meetingId || `active_${Date.now()}`,
        participants: data.participants || [],
        isActive: true
      };
      
      const exists = meetings.find(m => m.id === activeMeeting.id);
      if (!exists) {
        meetings.push(activeMeeting);
      }
    }
    
    // Phase A: normalize all participants at load-time (no storage mutation).
    state.allMeetings = meetings.map(_normalizeMeeting);
    
    renderAll();
    
    log('[Dashboard] Data loaded:', meetings.length, 'meetings');
    showToast('Dashboard refreshed', 'success');
  } catch (e) {
    log.error('[Dashboard] Error loading data:', e);
    showError(`Data load failed: ${e.message}`);
  } finally {
    state.isLoading = false;
    if (refreshBtn) refreshBtn.classList.remove('loading');
  }
}

function renderAll() {
  const components = [
    { name: 'Stats', func: calculateStats },
    { name: 'Overview', func: renderOverview },
    { name: 'Meetings', func: renderMeetingsList },
    { name: 'Tasks', func: renderTasksList },
    { name: 'Participants', func: renderParticipantsGrid },
    { name: 'Analytics', func: renderAnalytics },
    { name: 'StorageInfo', func: updateStorageInfo }
  ];

  components.forEach(comp => {
    try {
      comp.func();
    } catch (e) {
      log.error(`[Dashboard] Component ${comp.name} failed:`, e);
    }
  });
}

function calculateStats() {
  const filtered = filterMeetings(state.allMeetings);
  
  const totalMeetings = filtered.length;
  const totalMinutes = filtered.reduce((sum, m) => sum + (m.durationMinutes || 0), 0);
  const totalHours = Math.round(totalMinutes / 60 * 10) / 10;
  const avgDuration = totalMeetings > 0 ? Math.round(totalMinutes / totalMeetings) : 0;
  
  const allTasks = filtered.flatMap(m => m.rawTasks || []);
  const totalTasks = allTasks.length;
  
  const meetingsEl = document.getElementById('total-meetings');
  const hoursEl = document.getElementById('total-hours');
  const tasksEl = document.getElementById('total-tasks');
  const avgEl = document.getElementById('avg-duration');
  
  if (meetingsEl) meetingsEl.textContent = totalMeetings;
  if (hoursEl) hoursEl.textContent = `${totalHours}h`;
  if (tasksEl) tasksEl.textContent = totalTasks;
  if (avgEl) avgEl.textContent = `${avgDuration}m`;
  
  log('[Dashboard] Stats calculated:', { totalMeetings, totalHours, totalTasks, avgDuration });
}

function filterMeetings(meetings) {
  const now = new Date();
  let startDate = new Date(0);
  
  switch (state.currentDateRange) {
    case 'week':
      startDate = new Date(now - 7 * 24 * 60 * 60 * 1000);
      break;
    case 'month':
      startDate = new Date(now - 30 * 24 * 60 * 60 * 1000);
      break;
    case 'quarter':
      startDate = new Date(now - 90 * 24 * 60 * 60 * 1000);
      break;
    case 'all':
      startDate = new Date(0);
      break;
  }
  
  return meetings.filter(m => {
    const meetingDate = new Date(m.startTime || 0);
    return meetingDate >= startDate;
  });
}

function filterAndRenderData() {
  calculateStats();
  renderOverview();
  renderMeetingsList();
  renderTasksList();
  renderAnalytics();
}

function renderOverview() {
  const filtered = filterMeetings(state.allMeetings).slice(0, 5);
  const container = document.getElementById('recent-meetings-list');
  
  if (!container) return;
  
  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
        </svg>
        <p>No meetings yet. Start a meeting to see your history.</p>
      </div>`;
    return;
  }
  
  container.innerHTML = filtered.map(m => {
    const platform = m.platform || 'Unknown';
    const iconClass = platform.toLowerCase().includes('meet') ? 'meet-icon' : 
                      platform.toLowerCase().includes('zoom') ? 'zoom-icon' : 'teams-icon';
    const icon = platform.toLowerCase().includes('meet') ? '<img src="icons/google-meet48.png" class="platform-brand-logo" alt="Google Meet">' : 
                 platform.toLowerCase().includes('zoom') ? '<img src="icons/zoom48.png" class="platform-brand-logo" alt="Zoom">' : '<img src="icons/microsoft-teams-48.png" class="platform-brand-logo" alt="Microsoft Teams">';
    const date = new Date(m.startTime || 0).toLocaleDateString();
    const duration = `${m.durationMinutes || 0}m`;
    const tasks = m.rawTasks?.length || 0;
    
    return `
      <div class="recent-meeting-item" data-id="${escapeHTML(m.id)}">
        <div class="recent-meeting-icon ${iconClass}">${icon}</div>
        <div class="recent-meeting-info">
          <div class="recent-meeting-title">${escapeHTML(m.platform || 'Meeting')}</div>
          <div class="recent-meeting-meta">
            <span>${date}</span>
            <span>${duration}</span>
            <span>${tasks} tasks</span>
          </div>
        </div>
      </div>`;
  }).join('');
  
  container.querySelectorAll('.recent-meeting-item').forEach(item => {
    item.addEventListener('click', () => {
      switchView('meetings');
    });
  });
  
  renderPlatformChart(filtered);
  renderTopParticipants(filtered);
  renderActivityDays(filtered);
}

function renderPlatformChart(meetings) {
  const platformCounts = {
    'Google Meet': 0,
    'Zoom': 0,
    'Microsoft Teams': 0
  };
  
  meetings.forEach(m => {
    const platform = m.platform || '';
    if (platform.toLowerCase().includes('meet')) platformCounts['Google Meet']++;
    else if (platform.toLowerCase().includes('zoom')) platformCounts['Zoom']++;
    else if (platform.toLowerCase().includes('teams')) platformCounts['Microsoft Teams']++;
  });
  
  const maxCount = Math.max(...Object.values(platformCounts), 1);
  
  document.getElementById('bar-meet').style.width = `${(platformCounts['Google Meet'] / maxCount) * 100}%`;
  document.getElementById('bar-zoom').style.width = `${(platformCounts['Zoom'] / maxCount) * 100}%`;
  document.getElementById('bar-teams').style.width = `${(platformCounts['Microsoft Teams'] / maxCount) * 100}%`;
  
  document.getElementById('count-meet').textContent = platformCounts['Google Meet'];
  document.getElementById('count-zoom').textContent = platformCounts['Zoom'];
  document.getElementById('count-teams').textContent = platformCounts['Microsoft Teams'];
}

function renderTopParticipants(meetings) {
  // Phase A+D: aggregate by normalized key; exclude self (always attends every meeting —
  // they would trivially top the chart and make it meaningless).
  const participantCounts = {}; // key → { displayName, count, isHost, isSelf }

  meetings.forEach(m => {
    (m.participants || []).forEach(p => {
      const norm = _normalizeParticipant(p);
      if (!norm) return;
      if (!participantCounts[norm.key]) {
        participantCounts[norm.key] = {
          displayName: norm.name, count: 0,
          isHost: false, isSelf: false,
        };
      }
      participantCounts[norm.key].count++;
      // Latch: once seen as host/self, always marked.
      if (norm.isHost) participantCounts[norm.key].isHost = true;
      if (norm.isSelf) participantCounts[norm.key].isSelf = true;
    });
  });

  // Phase D: exclude self — only when isSelf is explicitly true (safe for legacy records).
  const sorted = Object.values(participantCounts)
    .filter(entry => entry.isSelf !== true)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const container = document.getElementById('top-participants');
  if (!container) return;

  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty-state small"><p>No participant data</p></div>';
    return;
  }

  container.innerHTML = sorted.map(({ displayName, count, isHost }) => {
    const avatarStyle = isHost
      ? 'background: linear-gradient(135deg, #f59e0b, #ef4444);'
      : `background: ${stringToColor(displayName)};`;
    const initial = (displayName || '?')[0].toUpperCase();
    // Strip role suffix from display label.
    const label = displayName
      .replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '')
      .trim() || displayName;
    const hostBadge = isHost ? ' <span class="badge badge-host" style="font-size:10px;">👑</span>' : '';
    return `
      <div class="participant-row">
        <div class="participant-avatar" style="${avatarStyle}">${escapeHTML(initial)}</div>
        <span class="participant-name">${escapeHTML(label)}${hostBadge}</span>
        <span class="participant-meetings">${count} meeting${count !== 1 ? 's' : ''}</span>
      </div>`;
  }).join('');
}

function renderActivityDays(meetings) {
  const dayCounts = [0, 0, 0, 0, 0, 0, 0];
  
  meetings.forEach(m => {
    const day = new Date(m.startTime || 0).getDay();
    dayCounts[day]++;
  });
  
  const maxCount = Math.max(...dayCounts, 1);
  
  for (let i = 0; i < 7; i++) {
    const bar = document.getElementById(`day-${i}`);
    const count = document.getElementById(`count-day-${i}`);
    if (bar) {
      bar.style.setProperty('--height', `${(dayCounts[i] / maxCount) * 100}%`);
    }
    if (count) {
      count.textContent = dayCounts[i];
    }
  }
}

function renderMeetingsList() {
  const filtered = filterMeetings(state.allMeetings);
  const searchTerm = (document.getElementById('meeting-search')?.value || '').toLowerCase();
  const platformFilter = document.getElementById('platform-filter')?.value || 'all';
  
  let filteredMeetings = filtered;
  
  if (searchTerm) {
    filteredMeetings = filteredMeetings.filter(m => {
      const summary = (m.summary || '').toLowerCase();
      const platform = (m.platform || '').toLowerCase();
      return summary.includes(searchTerm) || platform.includes(searchTerm);
    });
  }
  
  if (platformFilter !== 'all') {
    filteredMeetings = filteredMeetings.filter(m => m.platform === platformFilter);
  }
  
  const container = document.getElementById('meetings-list');
  if (!container) return;
  
  if (filteredMeetings.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
        </svg>
        <p>No meetings found</p>
      </div>`;
    return;
  }
  
  container.innerHTML = filteredMeetings.map(m => {
    const platform = m.platform || 'Unknown';
    const iconClass = platform.toLowerCase().includes('meet') ? 'meet-icon' : 
                      platform.toLowerCase().includes('zoom') ? 'zoom-icon' : 'teams-icon';
    const icon = platform.toLowerCase().includes('meet') ? '<img src="icons/google-meet48.png" class="platform-brand-logo" alt="Google Meet">' : 
                 platform.toLowerCase().includes('zoom') ? '<img src="icons/zoom48.png" class="platform-brand-logo" alt="Zoom">' : '<img src="icons/microsoft-teams-48.png" class="platform-brand-logo" alt="Microsoft Teams">';
    const date = new Date(m.startTime || 0).toLocaleDateString();
    const time = new Date(m.startTime || 0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const duration = `${m.durationMinutes || 0}m`;
    const tasks = m.rawTasks?.length || 0;
    const decisions = m.decisions?.length || 0;
    const summary = m.summary ? m.summary.substring(0, 80) + '...' : 'No summary';
    
    return `
      <div class="meeting-card" data-meeting-id="${escapeHTML(m.id)}">
        <div class="meeting-card-platform ${iconClass}">${icon}</div>
        <div class="meeting-card-content">
          <div class="meeting-card-title">${escapeHTML(platform)}</div>
          <div class="meeting-card-meta">
            <span>${date} ${time}</span>
            <span>${duration}</span>
            <span>${escapeHTML(summary)}</span>
          </div>
        </div>
        <div class="meeting-card-stats">
          <div class="meeting-stat">
            <div class="meeting-stat-value">${tasks}</div>
            <div class="meeting-stat-label">Tasks</div>
          </div>
          <div class="meeting-stat">
            <div class="meeting-stat-value">${decisions}</div>
            <div class="meeting-stat-label">Decisions</div>
          </div>
        </div>
      </div>`;
  }).join('');
  
  container.querySelectorAll('.meeting-card').forEach(card => {
    card.addEventListener('click', () => {
      const meetingId = card.dataset.meetingId;
      const meeting = state.allMeetings.find(m => m.id === meetingId);
      if (meeting) openMeetingModal(meeting);
    });
  });
}

function renderTasksList() {
  const filtered = filterMeetings(state.allMeetings);
  
  const allTasks = filtered.flatMap(m => (m.rawTasks || []).map((t, index) => {
    const id = `${m.id}_task_${index}`;
    const override = state.taskOverrides[id] || {};
    return {
      ...t,
      id,
      meetingId: m.id,
      platform: m.platform,
      status: override.status || 'pending',
      assigned_to: override.assigned_to !== undefined ? override.assigned_to : t.assigned_to,
      deadline: override.deadline || null
    };
  }));
  
  const total = allTasks.length;
  const completed = allTasks.filter(t => t.status === 'completed').length;
  const pending = total - completed;
  const assigned = allTasks.filter(t => t.assigned_to && t.status !== 'completed').length;
  const unassigned = pending - assigned;
  
  const totalEl = document.getElementById('tasks-total');
  const assignedEl = document.getElementById('tasks-assigned');
  const unassignedEl = document.getElementById('tasks-unassigned');
  const completedEl = document.getElementById('tasks-completed');
  const pendingEl = document.getElementById('tasks-pending');
  
  if (totalEl) totalEl.textContent = total;
  if (assignedEl) assignedEl.textContent = assigned;
  if (unassignedEl) unassignedEl.textContent = unassigned;
  if (completedEl) completedEl.textContent = completed;
  if (pendingEl) pendingEl.textContent = pending;
  
  const container = document.getElementById('tasks-list');
  if (!container) return;
  
  if (allTasks.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M9 11l3 3L22 4"></path>
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
        </svg>
        <p>No tasks found</p>
      </div>`;
    return;
  }
  
  const pendingTasks = allTasks.filter(t => t.status !== 'completed');
  const completedTasks = allTasks.filter(t => t.status === 'completed');
  
  const getParticipantOptions = (meetingId, selected) => {
    const meeting = state.allMeetings.find(m => m.id === meetingId);
    const participants = meeting?.participants || [];
    let opts = `<option value="">Unassigned</option>`;
    // Phase A: participants are already normalized {name,key,email} objects after _normalizeMeeting.
    // Compute the selected key once for exact matching — no fuzzy matching.
    const selectedKey = selected
      ? selected.replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '').toLowerCase().replace(/\s+/g, ' ').trim()
      : '';
    let hasSelected = false;
    participants.map(p => _normalizeParticipant(p)).filter(Boolean).forEach(({ name, key }) => {
      const isSelected = (key === selectedKey) ? 'selected' : '';
      if (isSelected) hasSelected = true;
      // Display label strips role suffix; value keeps original name for storage compatibility.
      const displayLabel = name.replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '').trim() || name;
      opts += `<option value="${escapeHTML(name)}" ${isSelected}>${escapeHTML(displayLabel)}</option>`;
    });
    if (selected && !hasSelected) {
      opts += `<option value="${escapeHTML(selected)}" selected>${escapeHTML(selected)}</option>`;
    }
    opts += `<option value="__other__">Other...</option>`;
    return opts;
  };
  
  const renderItem = (t) => {
    const isCompleted = t.status === 'completed';
    const checkClass = isCompleted ? 'task-checkbox checked' : 'task-checkbox';
    const checkInner = isCompleted ? '✓' : '';
    const itemClass = isCompleted ? 'task-item task-completed' : 'task-item';
    
    let dueBadge = '';
    if (t.deadline && !isCompleted) {
      dueBadge = `<span class="task-deadline">Due: ${escapeHTML(t.deadline)}</span>`;
    } else if (t.deadline && isCompleted) {
      dueBadge = `<span class="task-deadline">Was due: ${escapeHTML(t.deadline)}</span>`;
    }
    
    return `
      <div class="${itemClass}" data-task-id="${escapeHTML(t.id)}">
        <div class="task-header-row">
          <div class="${checkClass}" data-action="toggle-status">${checkInner}</div>
          <div class="task-content">
            <div class="task-title">${escapeHTML(t.task || t.description || 'Untitled task')}</div>
            <div class="task-meta">
              <span class="task-assignee">${escapeHTML(t.assigned_to || 'Unassigned')}</span>
              <span class="task-separator">•</span>
              <span class="task-platform">${escapeHTML(t.platform || '')}</span>
              ${dueBadge}
            </div>
          </div>
          <div class="task-actions">
            <button class="icon-btn edit-task-btn" data-action="edit-task" title="Edit task">✎</button>
          </div>
        </div>
        <div class="task-edit-form hidden">
          <div class="form-row">
            <label>Assignee</label>
            <select class="task-assignee-select" data-original="${escapeHTML(t.assigned_to || '')}">
              ${getParticipantOptions(t.meetingId, t.assigned_to)}
            </select>
            <input type="text" class="task-assignee-other hidden" placeholder="Enter name..." />
          </div>
          <div class="form-row">
            <label>Deadline</label>
            <input type="date" class="task-deadline-input" value="${escapeHTML(t.deadline || '')}" />
          </div>
          <div class="form-actions">
            <button class="btn btn-secondary cancel-edit-btn">Cancel</button>
            <button class="btn btn-primary save-edit-btn">Save</button>
          </div>
        </div>
      </div>
    `;
  };
  
  let html = '';
  
  if (pendingTasks.length > 0) {
    html += `<div class="tasks-section-title">Pending Tasks (${pendingTasks.length})</div>`;
    html += pendingTasks.map(renderItem).join('');
  }
  
  if (completedTasks.length > 0) {
    html += `<div class="tasks-section-title completed-title">Completed Tasks (${completedTasks.length})</div>`;
    html += completedTasks.map(renderItem).join('');
  }
  
  container.innerHTML = html;
  
  // Re-attach event listener exactly once
  if (!container.dataset.listenerAttached) {
    setupTaskEventListeners(container);
    container.dataset.listenerAttached = 'true';
  }
}

function setupTaskEventListeners(container) {
  container.addEventListener('click', async (e) => {
    const item = e.target.closest('.task-item');
    if (!item) return;
    
    const taskId = item.dataset.taskId;
    
    if (e.target.closest('.task-checkbox')) {
      const isCompleted = item.classList.contains('task-completed');
      const newStatus = isCompleted ? 'pending' : 'completed';
      
      state.taskOverrides[taskId] = state.taskOverrides[taskId] || {};
      state.taskOverrides[taskId].status = newStatus;
      state.taskOverrides[taskId].completedAt = newStatus === 'completed' ? Date.now() : null;
      
      await storage.set({ taskOverrides: state.taskOverrides });
      renderTasksList();
      return;
    }
    
    if (e.target.closest('.edit-task-btn')) {
      const form = item.querySelector('.task-edit-form');
      form.classList.toggle('hidden');
      return;
    }
    
    if (e.target.closest('.cancel-edit-btn')) {
      item.querySelector('.task-edit-form').classList.add('hidden');
      return;
    }
    
    if (e.target.closest('.save-edit-btn')) {
      const select = item.querySelector('.task-assignee-select');
      const otherInput = item.querySelector('.task-assignee-other');
      const dateInput = item.querySelector('.task-deadline-input');
      
      let assignee = select.value;
      if (assignee === '__other__') {
        assignee = otherInput.value.trim();
      }
      if (assignee === '') assignee = null;
      
      let deadline = dateInput.value || null;
      
      state.taskOverrides[taskId] = state.taskOverrides[taskId] || {};
      state.taskOverrides[taskId].assigned_to = assignee;
      state.taskOverrides[taskId].deadline = deadline;
      state.taskOverrides[taskId].editedAt = Date.now();
      
      await storage.set({ taskOverrides: state.taskOverrides });
      renderTasksList();
      return;
    }
  });
  
  container.addEventListener('change', (e) => {
    if (e.target.classList.contains('task-assignee-select')) {
      const select = e.target;
      const item = select.closest('.task-item');
      const otherInput = item.querySelector('.task-assignee-other');
      if (select.value === '__other__') {
        otherInput.classList.remove('hidden');
        otherInput.focus();
      } else {
        otherInput.classList.add('hidden');
      }
    }
  });
}

function renderParticipantsGrid() {
  const participantMap = {}; // key → { name, key, meetings, tasks, isHost, isSelf }

  state.allMeetings.forEach(m => {
    // Phase A+C: participants are {name, key, email, isHost, isSelf} after _normalizeMeeting.
    (m.participants || []).forEach(p => {
      const norm = _normalizeParticipant(p);
      if (!norm) return;
      if (!participantMap[norm.key]) {
        participantMap[norm.key] = {
          name: norm.name, key: norm.key, meetings: 0, tasks: 0,
          // Phase C: carry metadata — once true always true across meetings.
          isHost: false, isSelf: false,
        };
      }
      participantMap[norm.key].meetings++;
      // Latch: if ever seen as host/self, mark permanently.
      if (norm.isHost) participantMap[norm.key].isHost = true;
      if (norm.isSelf) participantMap[norm.key].isSelf = true;
    });

    // Match task assignees by exact normalized key — no fuzzy matching.
    (m.rawTasks || []).forEach(t => {
      const rawAssignee = t.assigned_to || t.who || '';
      if (!rawAssignee) return;
      const assigneeKey = rawAssignee
        .replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '')
        .toLowerCase().replace(/\s+/g, ' ').trim();
      if (assigneeKey && participantMap[assigneeKey]) {
        participantMap[assigneeKey].tasks++;
      }
    });
  });

  const participants = Object.values(participantMap).sort((a, b) => b.meetings - a.meetings);

  const container = document.getElementById('participants-grid');
  if (!container) return;

  if (participants.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
          <circle cx="9" cy="7" r="4"></circle>
        </svg>
        <p>No participants data</p>
      </div>`;
    return;
  }

  container.innerHTML = participants.map(p => {
    // Phase C: host gets a gold avatar gradient; self gets a subtle ring.
    const avatarStyle = p.isHost
      ? 'background: linear-gradient(135deg, #f59e0b, #ef4444);'
      : `background: ${stringToColor(p.name)};`;
    const initial = (p.name || '?')[0].toUpperCase();
    // Clean display name — strip role suffix for visual clarity.
    const displayName = p.name
      .replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '')
      .trim() || p.name;
    const badges = [
      // Phase 1 guardrail: do NOT show “👑 Host” badge in Participants tab.
      // Meeting modal keeps the host badge for record purposes.
      '',
      p.isSelf ? '<span class="badge badge-you" title="You">You</span>' : '',
    ].filter(Boolean).join(' ');
    return `
      <div class="participant-card-full${p.isHost ? ' host-card' : ''}">
        <div class="participant-avatar" style="${avatarStyle}">${escapeHTML(initial)}</div>
        <div class="participant-card-info">
          <div class="participant-card-name">${escapeHTML(displayName)} ${badges}</div>
          <div class="participant-card-email">${p.meetings} meeting${p.meetings !== 1 ? 's' : ''}</div>
        </div>
        <div class="participant-card-stats">
          <div class="participant-stat">
            <div class="participant-stat-value">${p.meetings}</div>
            <div class="participant-stat-label">Meetings</div>
          </div>
          <div class="participant-stat">
            <div class="participant-stat-value">${p.tasks}</div>
            <div class="participant-stat-label">Tasks</div>
          </div>
        </div>
      </div>`;
  }).join('');
}

function renderAnalytics() {
  try {
    if (typeof Chart === 'undefined') {
      log.warn('[Dashboard] Chart.js unavailable, skipping charts');
      return;
    }
    renderDurationTrend();
    renderTasksByAssignee();
    renderTopicsCloud();
  } catch (error) {
    log.error('[Dashboard] renderAnalytics failed:', error);
    // Hide chart containers on error
    ['duration-trend-chart', 'tasks-assignee-chart'].forEach(id => {
      const canvas = document.getElementById(id);
      if (canvas) canvas.closest('.chart-container')?.style.setProperty('display', 'none');
    });
    showError('Charts failed to render (network/CDN issue)');
  }
}

function renderDurationTrend() {
  const container = document.getElementById('duration-trend');
  if (!container) return;
  
  if (state.charts.durationTrend) {
    state.charts.durationTrend.destroy();
    state.charts.durationTrend = null;
  }
  
  const filtered = filterMeetings(state.allMeetings).slice(0, 10).reverse();
  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state small">Collect more data for insights</div>';
    return;
  }
  
  container.innerHTML = '<canvas id="duration-trend-chart"></canvas>';
  const chartCanvas = document.getElementById('duration-trend-chart');
  
  state.charts.durationTrend = new Chart(chartCanvas, {
    type: 'bar',
    data: {
      labels: filtered.map(m => new Date(m.startTime || 0).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
      datasets: [{
        label: 'Duration (min)',
        data: filtered.map(m => m.durationMinutes || 0),
        backgroundColor: 'rgba(79, 195, 247, 0.6)',
        borderColor: '#448AFF',
        borderWidth: 1,
        borderRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false }
      },
      scales: {
        y: {
          beginAtZero: true,
          grid: { color: 'rgba(0, 0, 0, 0.06)' },
          ticks: { color: '#4B5563' }
        },
        x: {
          grid: { display: false },
          ticks: { color: '#4B5563' }
        }
      }
    }
  });
}

function renderTasksByAssignee() {
  const container = document.getElementById('tasks-by-assignee');
  if (!container) return;
  
  if (state.charts.tasksAssignee) {
    state.charts.tasksAssignee.destroy();
    state.charts.tasksAssignee = null;
  }
  
  const filtered = filterMeetings(state.allMeetings);
  const assigneeCounts = {};
  
  filtered.forEach(m => {
    (m.rawTasks || []).forEach((t, index) => {
      const id = `${m.id}_task_${index}`;
      const override = state.taskOverrides?.[id] || {};
      // Phase A: pick up both 'assigned_to' and legacy 'who' field from LLM output.
      const rawAssignee = override.assigned_to !== undefined
        ? override.assigned_to
        : (t.assigned_to || t.who || '');
      // Strip role suffixes for consistent chart grouping — no fuzzy matching.
      const displayAssignee = rawAssignee
        ? (rawAssignee.replace(/\s*\((Host|Guest|You|Me|Co-host|Organiser|Organizer)\)\s*/gi, '').trim() || rawAssignee)
        : 'Unassigned';
      assigneeCounts[displayAssignee] = (assigneeCounts[displayAssignee] || 0) + 1;
    });
  });
  
  const sorted = Object.entries(assigneeCounts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  
  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty-state small">No task data available</div>';
    return;
  }
  
  container.innerHTML = '<canvas id="tasks-assignee-chart"></canvas>';
  const chartCanvas = document.getElementById('tasks-assignee-chart');
  
  const colors = sorted.map((_, i) => `hsl(${(i * 40) % 360}, 60%, 55%)`);
  
  state.charts.tasksAssignee = new Chart(chartCanvas, {
    type: 'bar',
    data: {
      labels: sorted.map(s => s[0]),
      datasets: [{
        label: 'Tasks',
        data: sorted.map(s => s[1]),
        backgroundColor: colors,
        borderRadius: 4
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false }
      },
      scales: {
        x: {
          beginAtZero: true,
          grid: { color: 'rgba(0, 0, 0, 0.06)' },
          ticks: { color: '#4B5563' }
        },
        y: {
          grid: { display: false },
          ticks: { color: '#4B5563' }
        }
      }
    }
  });
}

function renderTopicsCloud() {
  const container = document.getElementById('topics-cloud');
  if (!container) return;
  
  const filtered = filterMeetings(state.allMeetings);
  const topicCounts = {};
  
  filtered.forEach(m => {
    (m.keyTopics || []).forEach(topic => {
      const t = typeof topic === 'string' ? topic : topic.topic;
      if (t) {
        topicCounts[t] = (topicCounts[t] || 0) + 1;
      }
    });
  });
  
  const sorted = Object.entries(topicCounts).sort((a, b) => b[1] - a[1]).slice(0, 20);
  
  if (sorted.length === 0) {
    container.innerHTML = '<div class="empty-state small">No topics captured yet</div>';
    return;
  }
  
  container.innerHTML = sorted.map(([topic, count]) => {
    const sizes = ['12px', '13px', '14px', '15px', '16px'];
    const size = sizes[Math.min(count - 1, sizes.length - 1)];
    return `<span class="topic-tag" style="font-size: ${size}">${escapeHTML(topic)} (${count})</span>`;
  }).join('');
}

function updateStorageInfo() {
  navigator.storage.estimate().then(estimate => {
    const used = estimate.usage || 0;
    const quota = estimate.quota || 1;
    const percentage = Math.round((used / quota) * 100);
    
    const usedEl = document.getElementById('storage-used');
    const textEl = document.getElementById('storage-text');
    
    if (usedEl) usedEl.style.width = `${percentage}%`;
    if (textEl) textEl.textContent = `${formatBytes(used)} used of ${formatBytes(quota)}`;
  });
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function updateLastUpdated() {
  const el = document.getElementById('last-updated');
  if (el) {
    el.textContent = `Last updated: ${new Date().toLocaleTimeString()}`;
  }
}

function startAutoRefresh() {
  if (state.refreshInterval) {
    clearInterval(state.refreshInterval);
  }
  
  const intervalSelect = document.getElementById('refresh-interval');
  const seconds = parseInt(intervalSelect?.value || '60');
  
  if (seconds > 0) {
    state.refreshInterval = setInterval(async () => {
      await loadDashboardData();
      updateLastUpdated();
    }, seconds * 1000);
    log('[Dashboard] Auto-refresh enabled:', seconds, 'seconds');
  }
}

async function clearOldData() {
  const retentionSelect = document.getElementById('data-retention');
  const days = parseInt(retentionSelect?.value || '90');
  
  if (days <= 0) {
    alert('Data retention is set to Forever. Change it to clear old data.');
    return;
  }
  
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const data = await storage.get(['meetings']);
  const meetings = data.meetings || {};
  
  const filtered = {};
  Object.entries(meetings).forEach(([id, meeting]) => {
    if ((meeting.startTime || 0) >= cutoff) {
      filtered[id] = meeting;
    }
  });
  
  await storage.set({ meetings: filtered });
  await loadDashboardData();
  updateStorageInfo();
  log('[Dashboard] Cleared old data, kept', Object.keys(filtered).length, 'meetings');
}

function exportMeetingsToCSV() {
  const filtered = filterMeetings(state.allMeetings);
  
  if (filtered.length === 0) {
    alert('No meetings to export');
    return;
  }
  
  const headers = ['Date', 'Platform', 'Duration (min)', 'Tasks', 'Decisions', 'Summary'];
  const rows = filtered.map(m => [
    new Date(m.startTime || 0).toLocaleDateString(),
    m.platform || 'Unknown',
    m.durationMinutes || 0,
    m.rawTasks?.length || 0,
    m.decisions?.length || 0,
    (m.summary || '').replace(/"/g, '""')
  ]);
  
  const csv = [headers, ...rows].map(row => row.map(cell => `"${cell}"`).join(',')).join('\n');
  
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `meetings_export_${new Date().toISOString().split('T')[0]}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  
  log('[Dashboard] Exported', filtered.length, 'meetings to CSV');
}

function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

function stringToColor(str) {
  let hash = 0;
  for (let i = 0; i < (str || '').length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
  return `hsl(${Math.abs(hash) % 360}, 60%, 55%)`;
}

log('[Dashboard] Script loaded');
