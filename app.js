'use strict';
(() => {
  const CFG = window.APP_CONFIG || {};
  // drive.file: the app can only see and edit files it created itself (the notes file).
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
  const FILE_NAME = CFG.FILE_NAME || 'QuickNotes.json';
  const CONFIGURED = !!CFG.CLIENT_ID && !CFG.CLIENT_ID.startsWith('YOUR_');
  const TOMBSTONE_DAYS = 30;        // deleted notes are remembered this long so other devices see the delete
  const TRASH_DAYS = 7;             // notes in Trash are deleted for good after this long
  const POLL_MS = 15_000;           // check Drive for changes this often while the app is visible
  const PUSH_DELAY_MS = 1500;       // wait this long after the last keystroke before saving to Drive

  const COLORS = [
    ['default', 'Default'], ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['green', 'Green'],
    ['teal', 'Teal'], ['blue', 'Blue'], ['purple', 'Purple'], ['pink', 'Pink'], ['gray', 'Gray'],
  ];
  const COLOR_KEYS = new Set(COLORS.map((c) => c[0]));
  // Each tab gets the first of these that no other tab is using.
  const TAB_COLORS = ['amber', 'blue', 'green', 'purple', 'red', 'teal', 'pink', 'slate'];
  // The default tab. It only gets stored once it's renamed or a second tab is made.
  const HOME = { id: 'home', name: 'Home', color: 'amber', created: 0, updated: 0 };

  // ---------- persistence (localStorage, best effort) ----------
  const store = {
    get(k, d) {
      try { const v = localStorage.getItem('qn.' + k); return v == null ? d : JSON.parse(v); } catch { return d; }
    },
    set(k, v) { try { localStorage.setItem('qn.' + k, JSON.stringify(v)); } catch { /* full or blocked */ } },
    del(k) { try { localStorage.removeItem('qn.' + k); } catch { /* ignore */ } },
  };

  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  // Something shared to the app from Android's share sheet (see share_target in the manifest).
  // It's kept in localStorage until it has been added, so it survives a trip to Google sign-in.
  (function captureShare() {
    const q = new URLSearchParams(location.search);
    if (!['share_title', 'share_text', 'share_url'].some((k) => q.has(k))) return;
    const pending = store.get('pendingShares', []);
    pending.push({ title: q.get('share_title') || '', text: q.get('share_text') || '', url: q.get('share_url') || '' });
    store.set('pendingShares', pending);
    for (const k of ['share_title', 'share_text', 'share_url']) q.delete(k);
    const rest = q.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  })();

  // A note: {id, type: 'text'|'list', title, text, items: [{id, text, done}], color, pinned, tab,
  //          created, updated, trashed?, deleted?}. Timestamps are ms since epoch.
  // `trashed` is when the note was moved to Trash; `deleted` marks a note that is gone for good.
  function normNote(n) {
    if (!n || typeof n.id !== 'string' || !n.id) return null;
    const out = {
      id: n.id,
      type: n.type === 'list' ? 'list' : 'text',
      title: String(n.title ?? ''),
      text: String(n.text ?? ''),
      items: Array.isArray(n.items)
        ? n.items.filter((i) => i && typeof i === 'object')
          .map((i) => ({ id: String(i.id || uid()), text: String(i.text ?? ''), done: !!i.done }))
        : [],
      color: COLOR_KEYS.has(n.color) ? n.color : 'default',
      pinned: !!n.pinned,
      tab: typeof n.tab === 'string' && n.tab ? n.tab : HOME.id,
      created: Number(n.created) || 0,
      updated: Number(n.updated) || 0,
    };
    if (n.deleted) out.deleted = true;
    else if (Number(n.trashed)) out.trashed = Number(n.trashed);
    return out;
  }
  const normList = (arr) => (Array.isArray(arr) ? arr.map(normNote).filter(Boolean) : []);

  // A tab: {id, name, color, created, updated, deleted?}. Synced and merged like notes.
  function normTab(t) {
    if (!t || typeof t.id !== 'string' || !t.id) return null;
    const out = {
      id: t.id,
      name: String(t.name ?? '').trim() || 'Untitled',
      color: TAB_COLORS.includes(t.color) ? t.color : TAB_COLORS[0],
      created: Number(t.created) || 0,
      updated: Number(t.updated) || 0,
    };
    if (t.deleted) out.deleted = true;
    return out;
  }
  const normTabs = (arr) => (Array.isArray(arr) ? arr.map(normTab).filter(Boolean) : []);

  const state = {
    notes: normList(store.get('notes', [])),
    tabs: normTabs(store.get('tabs', [])),
    tab: store.get('tab', HOME.id),                  // the tab being shown (this device only)
    fileId: store.get('fileId', null),
    remoteVersion: store.get('remoteVersion', null), // Drive's version number of the file as last seen
    dirty: store.get('dirty', false),                // local changes not yet saved to Drive
    lastSync: 0,
    query: '',
    view: 'notes',                                   // 'notes' or 'trash'
  };
  let editSeq = 0;
  let token = store.get('token', null);              // {value, exp}

  const $ = (s) => document.querySelector(s);
  const els = {
    status: $('#status'), signinBtn: $('#signin-btn'), actions: $('#actions'), search: $('#search'),
    newNote: $('#new-note'), newList: $('#new-list'), trashBtn: $('#trash-btn'),
    tabs: $('#tabs'), tabList: $('#tab-list'), tabAdd: $('#tab-add'),
    trashBar: $('#trash-bar'), trashBack: $('#trash-back'), trashEmpty: $('#trash-empty'), trashNote: $('#trash-note'),
    pinnedSec: $('#pinned-sec'), pinned: $('#pinned'), othersHead: $('#others-head'), others: $('#others'),
    empty: $('#empty'),
    dlg: $('#editor'), title: $('#ed-title'), text: $('#ed-text'), items: $('#ed-items'),
    palette: $('#palette'), colorBtn: $('#ed-color'), pinBtn: $('#ed-pin'), convertBtn: $('#ed-convert'),
    emojiBtn: $('#ed-emoji'), emojiPanel: $('#emoji-panel'), moveBtn: $('#ed-move'),
    copyBtn: $('#ed-copy'), deleteBtn: $('#ed-delete'), doneBtn: $('#ed-done'), edTime: $('#ed-time'),
    notice: $('#ed-notice'), noticeMsg: $('#ed-notice-msg'), noticeBtn: $('#ed-notice-btn'),
    toast: $('#toast'), toastMsg: $('#toast-msg'), toastBtn: $('#toast-btn'),
  };

  const saveLocal = () => { store.set('notes', state.notes); store.set('tabs', state.tabs); };
  const byId = (id) => state.notes.find((n) => n.id === id);

  // Record a local change to a note or tab. The timestamp is always newer than the previous
  // one, so the edit wins a merge even if another device's clock runs ahead.
  function touch(n) {
    n.updated = Math.max(Date.now(), n.updated + 1);
    if (ed.id === n.id) { ed.knownUpdated = n.updated; els.edTime.textContent = 'Edited just now'; }
    saveLocal();
    editSeq++;
    state.dirty = true;
    store.set('dirty', true);
    renderAuth();
    scheduleSync(PUSH_DELAY_MS);
  }

  // ---------- trash ----------
  const live = (n) => !n.deleted && !n.trashed;
  const trashExpires = (n) => n.trashed + TRASH_DAYS * 86400_000;

  // Deletes a note for good. Only a small marker is kept, so the delete reaches other devices.
  function destroy(n) {
    n.deleted = true;
    delete n.trashed;
    n.title = ''; n.text = ''; n.items = [];
    touch(n);
  }

  // Notes that have been in Trash for TRASH_DAYS are deleted for good.
  function purgeTrash() {
    const now = Date.now();
    let any = false;
    for (const n of state.notes) if (n.trashed && !n.deleted && trashExpires(n) <= now) { destroy(n); any = true; }
    return any;
  }

  // ---------- time ----------
  function ago(t) {
    const s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 7 * 86400) return `${Math.floor(s / 86400)} d ago`;
    const d = new Date(t);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  }

  // ---------- merge ----------
  // Per note, the copy with the newer `updated` wins. Deleted notes stay as
  // tombstones for TOMBSTONE_DAYS so the delete reaches every device.
  function merge(local, remote) {
    const map = new Map(local.map((n) => [n.id, n]));
    for (const r of remote) {
      const l = map.get(r.id);
      if (!l || r.updated > l.updated) map.set(r.id, r);
    }
    const cutoff = Date.now() - TOMBSTONE_DAYS * 86400_000;
    return [...map.values()]
      .filter((n) => !(n.deleted && n.updated < cutoff))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const canonical = (notes) => JSON.stringify(notes);

  function parseFile(text) {
    if (!text.trim()) return { notes: [], tabs: [] };
    let j;
    try { j = JSON.parse(text); } catch {
      throw new Error(`${FILE_NAME} in Google Drive isn't valid JSON, so it was left alone. Fix or delete it.`);
    }
    return { notes: normList(Array.isArray(j) ? j : j?.notes), tabs: normTabs(j?.tabs) };
  }
  const serializeFile = (notes, tabs) => JSON.stringify({ app: 'QuickNotes', format: 1, notes, tabs }, null, 1) + '\n';
  const snapshot = (notes, tabs) => canonical({ notes: merge([], notes), tabs: merge([], tabs) });

  // ---------- Google auth ----------
  // Uses Google's redirect sign-in instead of a popup. A token lasts about an hour; to get a
  // new one the app briefly goes to Google, which sends it straight back (no prompt) while
  // you're still signed in to Google. This needs no tap, so syncing never has to ask you.
  class AuthError extends Error {}
  const REDIRECT_URI = new URL('./', location.href).href;
  const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
  const tokenValid = () => !!token && token.exp > Date.now() + 60_000;
  const signedInOnce = () => store.get('signedInOnce', false);
  let authNeeded = false;     // Google wants a tap (first sign-in, or it asked to confirm)
  let authMessage = '';
  let redirecting = false;    // the page is on its way to Google

  function authRedirect(interactive) {
    redirecting = true;
    const st = uid();
    store.set('authState', st);
    store.set('authAttempt', Date.now());
    const p = new URLSearchParams({
      client_id: CFG.CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'token',
      scope: SCOPE, include_granted_scopes: 'true', state: st,
    });
    const email = store.get('email', null);
    if (email) p.set('login_hint', email);
    if (!interactive) p.set('prompt', 'none');
    else if (!email) p.set('prompt', 'select_account');
    saveLocal();
    location.assign(`${AUTH_URL}?${p}`);
  }

  // Coming back from Google: the result is in the URL fragment.
  (function readAuthResponse() {
    if (!/[#&]state=/.test(location.hash)) return;
    const h = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    const expected = store.get('authState', null);
    store.del('authState');
    if (!expected || h.get('state') !== expected) return;
    // authAttempt is kept: if this token is rejected, we won't bounce straight back to Google.
    if (h.get('access_token')) {
      if (!(h.get('scope') || '').split(' ').includes(SCOPE)) {
        authNeeded = true;
        authMessage = 'Google Drive access was not allowed. Tap Sign in and tick the box.';
        return;
      }
      token = { value: h.get('access_token'), exp: Date.now() + Number(h.get('expires_in') || 3600) * 1000 };
      store.set('token', token);
      store.set('signedInOnce', true);
    } else {
      // interaction_required / login_required / consent_required etc.: needs a tap.
      authNeeded = true;
      const err = h.get('error');
      if (err === 'access_denied') authMessage = 'Google sign-in was cancelled';
      else if (!/_required$/.test(err || '')) authMessage = 'Google sign-in failed: ' + (err || 'unknown error');
    }
  })();

  // Gets a fresh token without asking, but only at a moment when the quick trip to
  // Google and back can't interrupt anything (no note open, nothing being typed).
  let lastActivity = Date.now();
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchmove']) {
    addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true });
  }
  function refreshAuthIfSafe({ idleMs = 0 } = {}) {
    if (!CONFIGURED || tokenValid() || authNeeded || !signedInOnce() || !navigator.onLine) return false;
    if (els.dlg.open || document.visibilityState !== 'visible') return false;
    if (document.activeElement === els.search && els.search.value) return false;
    if (Date.now() - lastActivity < idleMs) return false;
    // The last trip didn't come back with a token (e.g. Back was pressed on Google's page).
    if (Date.now() - store.get('authAttempt', 0) < 120_000) { authNeeded = true; renderAuth(); return false; }
    setStatus('Connecting to Google Drive…', false, true);
    authRedirect(false);
    return true;
  }

  // ---------- Drive API ----------
  async function api(url, opts = {}) {
    if (!tokenValid()) throw new AuthError('Sign in to sync');
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token.value}` } });
    if (res.status === 401) {
      token = null; store.del('token'); renderAuth();
      throw new AuthError('Google sign-in expired');
    }
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error?.message || msg; } catch { /* not JSON */ }
      const e = new Error(msg); e.status = res.status; throw e;
    }
    return res;
  }
  const qstr = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  async function findFile() {
    const p = new URLSearchParams({
      q: `name='${qstr(FILE_NAME)}' and trashed=false`,
      fields: 'files(id,version)', orderBy: 'createdTime', pageSize: '10', spaces: 'drive',
    });
    const j = await (await api(`${API}/files?${p}`)).json();
    return j.files?.[0] || null; // the oldest one, if two devices ever raced to create it
  }

  async function upload(fileId, body) {
    if (fileId) {
      const res = await api(`${UPLOAD_API}/files/${fileId}?uploadType=media&fields=id,version`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body,
      });
      return res.json();
    }
    const boundary = 'qn' + Math.random().toString(36).slice(2);
    const meta = { name: FILE_NAME, mimeType: 'application/json' };
    const multipart =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n--${boundary}--`;
    const res = await api(`${UPLOAD_API}/files?uploadType=multipart&fields=id,version`, {
      method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart,
    });
    return res.json();
  }

  // ---------- sync ----------
  let syncing = null;
  let syncAgain = false;
  let syncTimer = null;

  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => sync(), ms);
  }

  function sync(opts = {}) {
    clearTimeout(syncTimer);
    if (syncing) { syncAgain = true; return syncing; }
    syncing = doSync(opts).finally(() => {
      syncing = null;
      renderAuth();
      if (syncAgain) { syncAgain = false; sync(); }
    });
    renderAuth();
    return syncing;
  }

  async function doSync({ manual = false } = {}) {
    if (!CONFIGURED) return;
    if (!navigator.onLine) {
      setStatus(state.dirty ? 'Offline — changes are kept on this device' : 'Offline', false, true);
      return;
    }
    if (!tokenValid()) {
      if (refreshAuthIfSafe()) return;
      if (authNeeded || !signedInOnce()) setStatus(state.dirty ? 'Saved on this device only' : '', false, true);
      else if (state.dirty) setStatus('Not synced yet', false, true);
      return;
    }
    if (manual || state.dirty) setStatus('Syncing…', false, true);
    const seq = editSeq;
    try {
      let fileId = state.fileId;
      let version = null;
      if (fileId) {
        try {
          const meta = await (await api(`${API}/files/${fileId}?fields=version,trashed`)).json();
          if (meta.trashed) fileId = null; else version = meta.version;
        } catch (e) { if (e.status === 404) fileId = null; else throw e; }
      }
      if (!fileId) {
        const f = await findFile();
        if (f) { fileId = f.id; version = f.version; }
      }

      // Nothing changed on either side: skip the download.
      if (fileId && version === state.remoteVersion && !state.dirty) {
        state.lastSync = Date.now();
        if (manual) setStatus('Up to date');
        else if (/Syncing|Not synced|Offline|Saved on this|Network|expired/.test(els.status.textContent)) setStatus('');
        return;
      }
      if (!store.get('email', null)) {
        // Remembered so silent re-sign-in picks the right Google account.
        try {
          const about = await (await api(`${API}/about?fields=user(emailAddress)`)).json();
          if (about.user?.emailAddress) store.set('email', about.user.emailAddress);
        } catch { /* only a hint */ }
      }

      const remote = fileId ? parseFile(await (await api(`${API}/files/${fileId}?alt=media`)).text()) : { notes: [], tabs: [] };
      const merged = merge(state.notes, remote.notes);
      const mergedTabs = merge(state.tabs, remote.tabs);
      const before = snapshot(state.notes, state.tabs);
      let pushed = false;
      if (!fileId || snapshot(merged, mergedTabs) !== snapshot(remote.notes, remote.tabs)) {
        const res = await upload(fileId, serializeFile(merged, mergedTabs));
        fileId = res.id;
        version = res.version;
        pushed = true;
      }

      // Edits made while we were talking to Drive are newer, so they survive this merge.
      state.notes = merge(state.notes, merged);
      state.tabs = merge(state.tabs, mergedTabs);
      state.fileId = fileId;
      state.remoteVersion = version;
      if (editSeq === seq) state.dirty = false; else syncAgain = true;
      state.lastSync = Date.now();
      saveLocal();
      store.set('fileId', fileId);
      store.set('remoteVersion', version);
      store.set('dirty', state.dirty);

      const gotRemote = snapshot(state.notes, state.tabs) !== before;
      if (pushed) setStatus('Saved to Drive');
      else if (gotRemote) setStatus('Updated from Drive');
      else if (manual) setStatus('Up to date');
      else setStatus('');
      if (gotRemote) afterRemoteChange();
    } catch (e) {
      handleError(e);
    }
  }

  function handleError(e) {
    console.error(e);
    if (e instanceof AuthError) {
      renderAuth();
      if (!refreshAuthIfSafe()) setStatus(state.dirty ? 'Not synced yet' : '', false, true);
    }
    else if (!navigator.onLine) setStatus('Offline — changes are kept on this device', false, true);
    else if (e instanceof TypeError && /fetch|network/i.test(e.message)) setStatus('Network error — will retry', true);
    else setStatus(e.message, true);
  }

  // ---------- UI: status & auth ----------
  let statusTimer = null;
  function setStatus(msg, isError = false, sticky = false) {
    els.status.textContent = msg || '';
    els.status.classList.toggle('error', !!isError);
    clearTimeout(statusTimer);
    if (msg && !isError && !sticky) statusTimer = setTimeout(() => { els.status.textContent = ''; }, 3000);
  }

  // Changes are only allowed while signed in. An expired token still counts while it can be
  // renewed without a tap (and offline edits are fine); once Google needs a tap, notes are read only.
  const loggedIn = () => CONFIGURED && (tokenValid() || (signedInOnce() && !authNeeded));
  let wasLocked = null;

  // Says why nothing happened, with a way to sign in. Returns true when changes are allowed.
  function canEdit() {
    if (loggedIn()) return true;
    toast('Sign in to make changes', CONFIGURED ? { label: 'Sign in', fn: () => authRedirect(true) } : null);
    return false;
  }

  // The Sign in button only appears when Google needs you to tap something.
  function renderAuth() {
    const locked = !loggedIn();
    if (locked !== wasLocked) {
      wasLocked = locked;
      document.body.classList.toggle('locked', locked);
      if (ed.id) { renderEditor(); showLockNotice(); }
      renderGrid();
    }
    const need = CONFIGURED && !tokenValid() && (authNeeded || !signedInOnce());
    // Before the first sign-in, the big button in the middle of the page is enough.
    els.signinBtn.hidden = !need || !signedInOnce();
    // Search and the new-note buttons appear once you've signed in on this device.
    const signedOut = CONFIGURED && !signedInOnce() && !tokenValid();
    els.actions.hidden = signedOut || state.view === 'trash';
    els.tabs.hidden = signedOut || state.view === 'trash';
    els.trashBtn.hidden = signedOut || state.view === 'trash';
    if (need && authMessage) setStatus(authMessage, true);
  }

  els.signinBtn.addEventListener('click', () => authRedirect(true));

  // ---------- tabs ----------
  // Tabs in order. With no tabs stored there is just the default Home tab.
  function liveTabs() {
    const l = state.tabs.filter((t) => !t.deleted)
      .sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return l.length ? l : [{ ...HOME }];
  }
  const curTab = () => { const l = liveTabs(); return l.find((t) => t.id === state.tab) || l[0]; };
  // A note whose tab is gone (e.g. deleted on another device) shows in the first tab.
  const tabOf = (n) => { const l = liveTabs(); return l.some((t) => t.id === n.tab) ? n.tab : l[0].id; };
  const notesIn = (tabId) => state.notes.filter((n) => live(n) && tabOf(n) === tabId);

  // The stored copy of a tab, storing the default Home tab first if needed.
  function storedTab(id) {
    let t = state.tabs.find((x) => x.id === id);
    if (!t && id === HOME.id) { t = { ...HOME }; state.tabs.push(t); }
    if (t) delete t.deleted;
    return t;
  }

  function switchTab(id) {
    state.tab = id;
    store.set('tab', id);
    renderTabs();
    renderGrid();
  }

  let tabEditing = null; // id of the tab whose name is being typed
  function renderTabs() {
    const active = curTab();
    if (!tabEditing) {
      els.tabList.replaceChildren(...liveTabs().map((t) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tab';
        b.setAttribute('role', 'tab');
        b.dataset.tab = t.id;
        b.dataset.tabColor = t.color;
        b.setAttribute('aria-selected', String(t.id === active.id));
        b.textContent = t.name;
        if (t.id === active.id) b.title = 'Click to rename or delete this tab';
        return b;
      }));
    }
    els.search.placeholder = `Search ${active.name}…`;
    els.search.setAttribute('aria-label', `Search ${active.name}`);
  }

  // Turns a tab into a text box for typing its name, with the whole name selected.
  function editTabName(id) {
    if (!canEdit()) return;
    const b = els.tabList.querySelector(`.tab[data-tab="${CSS.escape(id)}"]`);
    if (!b) return;
    const old = b.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tab tab-input';
    input.dataset.tabColor = b.dataset.tabColor;
    input.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-label', 'Tab name');
    input.maxLength = 60;
    input.value = old;
    const fit = () => { input.size = Math.max(4, input.value.length + 1); };
    fit();
    input.addEventListener('input', fit);
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      tabEditing = null;
      const name = input.value.trim();
      if (save && name && name !== old) {
        const t = storedTab(id);
        t.name = name;
        touch(t);
      }
      renderTabs();
    };
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    tabEditing = id;
    b.replaceWith(input);
    input.focus();
    input.select();
  }

  function addTab() {
    if (!canEdit()) return;
    if (tabEditing) document.activeElement?.blur();
    if (!state.tabs.some((t) => !t.deleted)) touch(storedTab(HOME.id)); // keep Home once there are two tabs
    const used = new Set(liveTabs().map((t) => t.color));
    const color = TAB_COLORS.find((c) => !used.has(c)) || TAB_COLORS[liveTabs().length % TAB_COLORS.length];
    const t = { id: uid(), name: 'New tab', color, created: Date.now(), updated: 0 };
    state.tabs.push(t);
    touch(t);
    switchTab(t.id);
    els.tabList.lastElementChild?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    editTabName(t.id);
  }

  // Only an empty tab can be deleted, and never the last one, so no need to ask.
  function deleteTab(id) {
    if (!canEdit()) return;
    const t = liveTabs().find((x) => x.id === id);
    if (!t || liveTabs().length < 2) return;
    const count = notesIn(id).length;
    if (count) { toast(`Move or delete the ${count} note${count === 1 ? '' : 's'} in “${t.name}” first`); return; }
    const st = storedTab(id);
    st.deleted = true;
    touch(st);
    switchTab(liveTabs()[0].id);
  }

  els.tabList.addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b || b.classList.contains('tab-input')) return;
    if (b.dataset.tab !== curTab().id) { switchTab(b.dataset.tab); return; }
    if (!loggedIn()) return;
    const id = b.dataset.tab;
    const entries = [{ label: 'Rename', fn: () => editTabName(id) }];
    if (liveTabs().length > 1) entries.push({ label: 'Delete tab', fn: () => deleteTab(id) });
    openMenu(b, entries);
  });
  // Double-click a tab to rename it straight away.
  els.tabList.addEventListener('dblclick', (e) => {
    const b = e.target.closest('.tab');
    if (!b || b.classList.contains('tab-input') || !loggedIn()) return;
    closeMenu();
    editTabName(b.dataset.tab);
  });
  els.tabAdd.addEventListener('click', addTab);

  // ---------- small pop-up menu ----------
  let menuEl = null;
  let menuAnchor = null;
  let menuClosed = { anchor: null, at: 0 };
  function closeMenu() {
    if (menuEl) menuClosed = { anchor: menuAnchor, at: Date.now() };
    menuEl?.remove();
    menuEl = menuAnchor = null;
  }
  // entries: [{label, fn, color?}]
  function openMenu(anchor, entries) {
    // Clicking the button again closes the menu instead of reopening it.
    if (menuClosed.anchor === anchor && Date.now() - menuClosed.at < 400) return;
    closeMenu();
    menuAnchor = anchor;
    const m = document.createElement('div');
    m.className = 'menu';
    m.setAttribute('role', 'menu');
    for (const it of entries) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.textContent = it.label;
      if (it.color) { b.dataset.tabColor = it.color; b.classList.add('has-dot'); }
      b.addEventListener('click', () => { closeMenu(); it.fn(); });
      m.append(b);
    }
    // Inside the editor the menu has to be in the dialog to show above it.
    (anchor.closest('dialog') || document.body).append(m);
    menuEl = m;
    const a = anchor.getBoundingClientRect();
    const r = m.getBoundingClientRect();
    const below = a.bottom + 4 + r.height <= innerHeight;
    m.style.top = (below ? a.bottom + 4 : Math.max(4, a.top - 4 - r.height)) + 'px';
    m.style.left = Math.max(4, Math.min(a.left, innerWidth - r.width - 4)) + 'px';
    m.querySelector('button')?.focus();
  }
  document.addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
  document.addEventListener('keydown', (e) => {
    if (menuEl && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); }
  }, true);
  addEventListener('resize', closeMenu);

  // ---------- UI: grid of note cards ----------
  function matches(n, terms) {
    if (!terms.length) return true;
    const hay = (n.title + '\n' + (n.type === 'list' ? n.items.map((i) => i.text).join('\n') : n.text)).toLowerCase();
    return terms.every((t) => hay.includes(t));
  }

  function renderGrid() {
    const terms = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (state.view === 'trash') { renderTrash(); return; }
    els.trashBar.hidden = true;
    els.trashNote.hidden = true;
    const tab = curTab();
    const shown = notesIn(tab.id).filter((n) => matches(n, terms)).sort((a, b) => b.created - a.created);
    const pinned = shown.filter((n) => n.pinned);
    const others = shown.filter((n) => !n.pinned);

    els.pinnedSec.hidden = !pinned.length;
    els.pinned.replaceChildren(...pinned.map((n) => card(n)));
    els.othersHead.hidden = !pinned.length || !others.length;
    els.others.replaceChildren(...others.map((n) => card(n)));

    els.empty.hidden = !!shown.length;
    if (!shown.length) {
      els.empty.replaceChildren();
      if (terms.length) {
        els.empty.textContent = `No notes in ${tab.name} match your search.`;
      } else if (!CONFIGURED) {
        els.empty.innerHTML = '<p>Setup needed: put your Google OAuth client ID in <code>config.js</code>. See README.md.</p>';
      } else if (!signedInOnce() && !tokenValid()) {
        const p = document.createElement('p');
        p.textContent = 'Sign in with Google to keep your notes in sync across devices.';
        const b = document.createElement('button');
        b.className = 'btn primary';
        b.type = 'button';
        b.textContent = 'Sign in with Google';
        b.addEventListener('click', () => authRedirect(true));
        els.empty.append(p, b);
      } else {
        els.empty.textContent = liveTabs().length > 1
          ? `No notes in ${tab.name} yet. Tap + Note or + List to add one.`
          : 'No notes yet. Tap + Note or + List to add one.';
      }
    }
    markClipped();
  }

  function markClipped() {
    for (const c of document.querySelectorAll('.card')) c.classList.toggle('clipped', c.scrollHeight > c.clientHeight + 1);
  }

  function renderTrash() {
    const shown = state.notes.filter((n) => n.trashed && !n.deleted).sort((a, b) => b.trashed - a.trashed);
    els.trashBar.hidden = false;
    els.trashNote.hidden = false;
    els.trashEmpty.disabled = !shown.length;
    els.pinnedSec.hidden = true;
    els.pinned.replaceChildren();
    els.othersHead.hidden = true;
    els.others.replaceChildren(...shown.map((n) => card(n, true)));
    els.empty.hidden = !!shown.length;
    els.empty.textContent = 'Trash is empty.';
    markClipped();
  }

  function showView(view) {
    if (state.view === view) return;
    state.view = view;
    renderAuth();
    renderGrid();
    scrollTo(0, 0);
  }
  function openTrash() {
    if (state.view === 'trash') return;
    history.pushState({ qnTrash: true }, '');
    showView('trash');
  }
  function closeTrash() {
    if (history.state?.qnTrash) history.back(); // popstate switches the view back
    else showView('notes');
  }

  // Turns URLs into links; everything else stays as plain text nodes.
  function linkify(parent, text) {
    const re = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      const a = document.createElement('a');
      a.href = m[0];
      a.textContent = m[0];
      a.target = '_blank';
      a.rel = 'noopener';
      parent.append(a);
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  function card(n, inTrash = false) {
    const el = document.createElement('div');
    el.className = 'card' + (inTrash ? ' trashed' : '');
    el.dataset.id = n.id;
    el.dataset.color = n.color;
    if (!inTrash) {
      el.tabIndex = 0;
      el.setAttribute('aria-label', `Open ${n.type === 'list' ? 'list' : 'note'}${n.title ? ': ' + n.title : ''}`);
    }

    if (n.title.trim()) {
      const h = document.createElement('h3');
      h.textContent = n.title;
      el.append(h);
    }
    if (n.type === 'list') {
      const open = n.items.filter((i) => !i.done && i.text.trim());
      const done = n.items.filter((i) => i.done && i.text.trim());
      const ul = document.createElement('ul');
      ul.className = 'card-list';
      for (const i of open.slice(0, 10)) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'check';
        b.dataset.item = i.id;
        b.disabled = inTrash || !loggedIn();
        b.setAttribute('aria-label', `Mark done: ${i.text}`);
        const span = document.createElement('span');
        linkify(span, i.text);
        li.append(b, span);
        ul.append(li);
      }
      if (open.length) el.append(ul);
      const more = [];
      if (open.length > 10) more.push(`+ ${open.length - 10} more`);
      if (done.length) more.push(`${done.length} checked`);
      if (!open.length && !done.length) more.push('Empty list');
      if (more.length) {
        const p = document.createElement('div');
        p.className = 'card-more';
        p.textContent = more.join(' · ');
        el.append(p);
      }
    } else if (n.text.trim()) {
      const div = document.createElement('div');
      div.className = 'card-text';
      linkify(div, n.text.length > 1200 ? n.text.slice(0, 1200) + '…' : n.text);
      el.append(div);
    } else if (!n.title.trim()) {
      const p = document.createElement('div');
      p.className = 'card-more';
      p.textContent = 'Empty note';
      el.append(p);
    }
    const t = document.createElement('span');
    t.className = 'card-time';
    if (inTrash) {
      const days = Math.max(1, Math.ceil((trashExpires(n) - Date.now()) / 86400_000));
      t.textContent = `Deleted forever in ${days} day${days === 1 ? '' : 's'}`;
    } else {
      t.textContent = 'Edited ' + ago(n.updated);
    }
    el.append(t);
    if (inTrash) {
      const bar = document.createElement('div');
      bar.className = 'card-actions';
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'btn small restore';
      restore.textContent = 'Restore';
      const kill = document.createElement('button');
      kill.type = 'button';
      kill.className = 'btn small destroy';
      kill.textContent = 'Delete forever';
      bar.append(restore, kill);
      el.append(bar);
    }
    return el;
  }

  function onGridClick(e) {
    if (e.target.closest('a')) return;
    const c = e.target.closest('.card');
    if (!c) return;
    if (c.classList.contains('trashed')) {
      const n = byId(c.dataset.id);
      if (!n?.trashed) return;
      if (e.target.closest('.restore, .destroy') && !canEdit()) return;
      if (e.target.closest('.restore')) {
        delete n.trashed;
        touch(n);
        renderGrid();
        toast('Restored', {
          label: 'Open',
          fn: () => {
            // Leave Trash without history.back(), which would land after the editor opens and close it.
            if (history.state?.qnTrash) history.replaceState(null, '');
            showView('notes');
            openEditor(n.id);
          },
        });
      } else if (e.target.closest('.destroy')) {
        if (!confirm('Delete this forever? This can\'t be undone.')) return;
        destroy(n);
        renderGrid();
      }
      return;
    }
    const check = e.target.closest('.check');
    if (check) {
      if (!canEdit()) return;
      const n = byId(c.dataset.id);
      const item = n?.items.find((i) => i.id === check.dataset.item);
      if (item) { item.done = true; touch(n); renderGrid(); toast('Checked off', { label: 'Undo', fn: () => { item.done = false; touch(n); renderGrid(); } }); }
      return;
    }
    openEditor(c.dataset.id, null, c);
  }
  function onGridKey(e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('card')) {
      e.preventDefault();
      openEditor(e.target.dataset.id, null, e.target);
    }
  }
  for (const g of [els.pinned, els.others]) {
    g.addEventListener('click', onGridClick);
    g.addEventListener('keydown', onGridKey);
  }

  // ---------- editor ----------
  const ed = { id: null, knownUpdated: 0, showChecked: false };
  let noticeTimer = null; // editor bar notice, see showNotice()
  let noticeAction = null;
  const cur = () => (ed.id ? byId(ed.id) : null);

  // Size the editor to the part of the screen the on-screen keyboard leaves visible,
  // so the toolbar sits just above the keyboard instead of hidden behind it.
  const vv = window.visualViewport;
  if (vv) {
    const fitViewport = () => {
      const root = document.documentElement.style;
      root.setProperty('--vv-h', vv.height + 'px');
      root.setProperty('--vv-top', vv.offsetTop + 'px');
    };
    vv.addEventListener('resize', fitViewport);
    vv.addEventListener('scroll', fitViewport);
    fitViewport();
  }

  // Grows a textarea to fit its text. Measuring briefly collapses it, which would pull the
  // editor's scroll position up and make the browser jump to the caret, so the scroll is kept.
  function autosize(ta) {
    const sc = ta.closest('.ed-scroll');
    const top = sc?.scrollTop;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
    if (sc && sc.scrollTop !== top) sc.scrollTop = top;
  }

  function newNote(type) {
    if (!canEdit()) return;
    const now = Date.now();
    const n = normNote({
      id: uid(), type, tab: curTab().id, created: now, updated: now,
      items: type === 'list' ? [{ id: uid(), text: '', done: false }] : [],
    });
    state.notes.push(n);
    saveLocal();
    openEditor(n.id, type === 'list' ? 'item' : 'text');
  }

  // Grow the editor out of the card that was clicked, like a quick zoom.
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  // Returns the animations (or null if there's nothing to animate). Closing runs the same thing in reverse.
  function zoomCard(cardEl, closing) {
    if (!cardEl || reduceMotion.matches || !els.dlg.animate) return null;
    const a = cardEl.getBoundingClientRect();
    const b = els.dlg.getBoundingClientRect();
    if (!a.width || !b.width) return null;
    const card = `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})`;
    const frames = [
      { transformOrigin: '0 0', transform: card, opacity: 0.6 },
      { transformOrigin: '0 0', transform: 'none', opacity: 1 },
    ];
    const opts = {
      duration: closing ? 150 : 180,
      easing: closing ? 'cubic-bezier(0.3, 0, 0.8, 0.15)' : 'cubic-bezier(0.2, 0, 0, 1)',
      direction: closing ? 'reverse' : 'normal',
      fill: closing ? 'forwards' : 'none', // stay shrunk until the dialog actually closes
    };
    const anims = [els.dlg.animate(frames, opts)];
    try { anims.push(els.dlg.animate({ opacity: [0, 1] }, { ...opts, pseudoElement: '::backdrop' })); } catch {}
    return anims;
  }
  const cardFor = (id) => id && document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);

  function openEditor(id, focus, fromEl) {
    const n = byId(id);
    if (!n) return;
    if (ed.id !== id) ed.showChecked = false; // checked items always start collapsed
    if (ed.id !== id) hideNotice();
    // Opened from somewhere else (e.g. a toast): show the note's tab behind it.
    if (state.view === 'notes' && tabOf(n) !== curTab().id) switchTab(tabOf(n));
    ed.id = id;
    ed.lastField = null;
    hidePanels();
    renderEditor();
    showLockNotice();
    if (!els.dlg.open) {
      els.dlg.showModal();
      zoomCard(fromEl, false);
      history.pushState({ qnEditor: true }, '');
    }
    requestAnimationFrame(() => {
      autosize(els.text);
      for (const ta of els.items.querySelectorAll('textarea')) autosize(ta);
      if (focus === 'title') els.title.focus();
      else if (focus === 'text') els.text.focus();
      else if (focus === 'item') els.items.querySelector('textarea')?.focus();
      else els.dlg.focus();
    });
  }

  function renderEditor(focusItem, caret) {
    const n = cur();
    if (!n) return;
    ed.knownUpdated = n.updated;
    els.dlg.dataset.color = n.color;
    els.title.readOnly = els.text.readOnly = !loggedIn();
    if (els.title.value !== n.title) els.title.value = n.title;
    const isList = n.type === 'list';
    els.text.hidden = isList;
    els.items.hidden = !isList;
    if (isList) renderItems(focusItem, caret);
    else if (els.text.value !== n.text) { els.text.value = n.text; autosize(els.text); }
    els.pinBtn.setAttribute('aria-pressed', String(n.pinned));
    const pinLabel = n.pinned ? 'Unpin' : 'Pin';
    els.pinBtn.title = pinLabel;
    els.pinBtn.setAttribute('aria-label', pinLabel);
    els.moveBtn.hidden = liveTabs().length < 2;
    const conv = isList ? 'Convert to plain note' : 'Convert to checklist';
    els.convertBtn.title = conv;
    els.convertBtn.setAttribute('aria-label', conv);
    for (const s of els.palette.children) s.setAttribute('aria-pressed', String(s.dataset.color === n.color));
    els.edTime.textContent = n.updated ? 'Edited ' + ago(n.updated) : '';
  }

  // Re-renders the open note after a change arrived from Drive, keeping the cursor where it was.
  function afterRemoteChange() {
    purgeTrash();
    renderTabs();
    renderGrid();
    if (!ed.id) return;
    const n = cur();
    if (!n || !live(n)) {
      ed.id = null;
      els.dlg.close();
      toast(n?.trashed ? 'This note was moved to Trash on another device' : 'This note was deleted on another device');
      return;
    }
    if (n.updated === ed.knownUpdated) return;
    const a = document.activeElement;
    let focusItem = null;
    let caret = null;
    if (a?.tagName === 'TEXTAREA' || a?.tagName === 'INPUT') caret = a.selectionStart;
    if (a?.closest?.('.item-row')) focusItem = a.closest('.item-row').dataset.id;
    renderEditor(focusItem, caret);
    if ((a === els.title || a === els.text) && caret != null) { a.focus(); a.setSelectionRange(caret, caret); }
  }

  // Shrinks the editor back into its card, then closes it. Pass instant=true to skip the animation.
  let closing = null;
  function closeEditor(instant) {
    if (!els.dlg.open || closing) return;
    const anims = instant === true ? null : zoomCard(cardFor(ed.id), true);
    if (!anims) { els.dlg.close(); return; }
    closing = anims;
    anims[0].finished.catch(() => {}).then(() => {
      if (closing !== anims) return;
      closing = null;
      els.dlg.close();
      for (const an of anims) an.cancel();
    });
  }
  // Escape key: animate like the other ways of closing.
  els.dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeEditor(); });

  const isEmpty = (n) => !n.title.trim() &&
    (n.type === 'list' ? n.items.every((i) => !i.text.trim()) : !n.text.trim());

  els.dlg.addEventListener('close', () => {
    if (closing) { for (const an of closing) an.cancel(); closing = null; }
    const n = cur();
    ed.id = null;
    hideNotice();
    if (n && live(n) && isEmpty(n) && loggedIn()) { n.deleted = true; touch(n); }
    if (history.state?.qnEditor) history.back();
    renderGrid();
    if (state.dirty) scheduleSync(200);
  });
  // The phone's back button closes the editor instead of leaving the app.
  // It also leaves Trash.
  window.addEventListener('popstate', () => {
    if (els.dlg.open) closeEditor();
    else if (state.view === 'trash' && !history.state?.qnTrash) showView('notes');
  });
  if (history.state?.qnEditor || history.state?.qnTrash) history.replaceState(null, '');

  // Clicking the dimmed area around the dialog closes it. Both the press and the release
  // must be outside, so dragging a text selection out of the note doesn't close it.
  const onBackdrop = (e) => {
    if (e.target !== els.dlg) return false;
    const r = els.dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedBackdrop = false;
  els.dlg.addEventListener('pointerdown', (e) => { pressedBackdrop = onBackdrop(e); });
  els.dlg.addEventListener('click', (e) => {
    if (pressedBackdrop && onBackdrop(e)) closeEditor();
    pressedBackdrop = false;
  });

  els.title.addEventListener('input', () => {
    const n = cur();
    if (!n) return;
    if (!loggedIn()) { els.title.value = n.title; return; }
    n.title = els.title.value;
    touch(n);
  });
  els.title.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    const n = cur();
    if (n?.type === 'list') els.items.querySelector('textarea')?.focus(); else els.text.focus();
  });
  els.text.addEventListener('input', () => {
    const n = cur();
    if (!n) return;
    if (!loggedIn()) { els.text.value = n.text; return; }
    n.text = els.text.value;
    autosize(els.text);
    touch(n);
  });

  // Replaces part of a textarea's text as if typed, so Undo still works where the browser
  // allows it, and fires the usual input event.
  function replaceText(ta, from, to, str, asTyped = true) {
    ta.focus();
    ta.setSelectionRange(from, to);
    if (asTyped && document.execCommand?.('insertText', false, str)) return;
    ta.setRangeText(str, from, to, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Lines starting with "- " or "* " are list items: Enter starts the next one,
  // and Enter on an empty one ends the list.
  function continueBullet(asTyped) {
    const ta = els.text;
    const s = ta.selectionStart;
    if (s !== ta.selectionEnd) return false;
    const v = ta.value;
    const start = v.lastIndexOf('\n', s - 1) + 1;
    let end = v.indexOf('\n', s);
    if (end < 0) end = v.length;
    const m = v.slice(start, s).match(/^(\s*)([-*])\s+(.*)$/);
    if (!m) return false;
    if (!m[3].trim() && !v.slice(s, end).trim()) replaceText(ta, start, end, '', asTyped);
    else replaceText(ta, s, s, '\n' + m[1] + m[2] + ' ', asTyped);
    return true;
  }
  els.text.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || !loggedIn()) return;
    if (continueBullet(true)) e.preventDefault();
  });
  // Phone keyboards often don't send an Enter keydown, only the new line itself.
  els.text.addEventListener('beforeinput', (e) => {
    if (!/^insert(LineBreak|Paragraph)$/.test(e.inputType) || !loggedIn()) return;
    if (continueBullet(false)) e.preventDefault();
  });

  // ---- checklist editing ----
  // Parses one pasted/converted line, recognising common checkbox markers.
  function parseLine(line) {
    let s = line.trim();
    let done = false;
    const m = s.match(/^(?:[-*•]\s*)?(?:\[( |x|X)\]|☐|☑|✓|✔)\s*/);
    if (m) { done = /[xX☑✓✔]/.test(m[0]); s = s.slice(m[0].length); }
    else s = s.replace(/^[-*•]\s+/, '');
    return { text: s, done };
  }

  function renderItems(focusId, caret) {
    const n = cur();
    const open = n.items.filter((i) => !i.done);
    const done = n.items.filter((i) => i.done);
    const frag = document.createDocumentFragment();
    for (const i of open) frag.append(itemRow(i));
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add-item';
    add.textContent = '+ List item';
    frag.append(add);
    if (done.length) {
      const det = document.createElement('details');
      det.className = 'done-group';
      det.open = ed.showChecked;
      det.addEventListener('toggle', () => { ed.showChecked = det.open; });
      const sum = document.createElement('summary');
      const label = document.createElement('span');
      label.className = 'done-label';
      label.textContent = `${done.length} checked item${done.length === 1 ? '' : 's'}`;
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'clear-checked';
      clear.textContent = 'Delete checked';
      sum.append(label, clear);
      det.append(sum, ...done.map(itemRow));
      frag.append(det);
    }
    els.items.replaceChildren(frag);
    for (const ta of els.items.querySelectorAll('textarea')) autosize(ta);
    if (focusId) {
      const ta = els.items.querySelector(`.item-row[data-id="${CSS.escape(focusId)}"] textarea`);
      if (ta) {
        ta.focus();
        const p = caret == null ? ta.value.length : Math.min(caret, ta.value.length);
        ta.setSelectionRange(p, p);
      }
    }
  }

  function itemRow(i) {
    const row = document.createElement('div');
    row.className = 'item-row' + (i.done ? ' done' : '');
    row.dataset.id = i.id;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = i.done;
    cb.disabled = !loggedIn();
    cb.setAttribute('aria-label', 'Done');
    const ta = document.createElement('textarea');
    ta.rows = 1;
    ta.readOnly = !loggedIn();
    ta.value = i.text;
    ta.placeholder = 'List item';
    ta.enterKeyHint = 'next';
    ta.setAttribute('aria-label', 'List item');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'item-del';
    del.textContent = '✕';
    del.setAttribute('aria-label', 'Remove item');
    row.append(cb, ta, del);
    return row;
  }

  function itemCtx(target) {
    const row = target.closest('.item-row');
    const n = cur();
    if (!row || !n) return null;
    const idx = n.items.findIndex((i) => i.id === row.dataset.id);
    return idx < 0 ? null : { n, idx, item: n.items[idx], row };
  }

  // The visible item just above this one (same section), for Backspace navigation.
  function prevVisible(n, item) {
    const group = n.items.filter((i) => i.done === item.done);
    return group[group.indexOf(item) - 1] || null;
  }

  // The last unchecked item, if it is blank: a new item at the bottom would just
  // be a second empty row, so we reuse this one instead.
  function blankBottom(n) {
    const open = n.items.filter((i) => !i.done);
    const last = open[open.length - 1];
    return last && !last.text.trim() ? last : null;
  }

  els.items.addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    const c = itemCtx(e.target);
    if (!c) return;
    if (!canEdit()) { e.target.checked = c.item.done; return; }
    c.item.done = e.target.checked;
    touch(c.n);
    renderItems();
  });

  els.items.addEventListener('input', (e) => {
    if (e.target.tagName !== 'TEXTAREA') return;
    const c = itemCtx(e.target);
    if (!c) return;
    if (!loggedIn()) { e.target.value = c.item.text; return; }
    // Some phone keyboards insert a newline instead of sending an Enter keydown.
    if (e.target.value.includes('\n')) {
      const [first, ...rest] = e.target.value.split('\n');
      if (!c.item.done && blankBottom(c.n) === c.item && !first.trim() && rest.every((t) => !t.trim())) {
        e.target.value = c.item.text;
        return;
      }
      c.item.text = first;
      const added = rest.map((t) => ({ id: uid(), text: t, done: false }));
      c.n.items.splice(c.idx + 1, 0, ...added);
      touch(c.n);
      renderItems(added[added.length - 1].id, 0);
      return;
    }
    c.item.text = e.target.value;
    autosize(e.target);
    touch(c.n);
  });

  els.items.addEventListener('keydown', (e) => {
    if (e.target.tagName !== 'TEXTAREA' || e.isComposing || !loggedIn()) return;
    const c = itemCtx(e.target);
    if (!c) return;
    const ta = e.target;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!c.item.done && blankBottom(c.n) === c.item) return;
      const pos = ta.selectionStart;
      const after = ta.value.slice(ta.selectionEnd);
      c.item.text = ta.value.slice(0, pos);
      const ni = { id: uid(), text: after, done: false };
      c.n.items.splice(c.idx + 1, 0, ni);
      touch(c.n);
      renderItems(ni.id, 0);
    } else if (e.key === 'Backspace' && ta.selectionStart === 0 && ta.selectionEnd === 0) {
      const prev = prevVisible(c.n, c.item);
      if (!c.item.text) {
        e.preventDefault();
        c.n.items.splice(c.idx, 1);
        touch(c.n);
        renderItems(prev?.id);
      } else if (prev) {
        e.preventDefault();
        const len = prev.text.length;
        prev.text += c.item.text;
        c.n.items.splice(c.idx, 1);
        touch(c.n);
        renderItems(prev.id, len);
      }
    }
  });

  els.items.addEventListener('paste', (e) => {
    if (e.target.tagName !== 'TEXTAREA' || !loggedIn()) return;
    const text = e.clipboardData?.getData('text/plain') || '';
    if (!/\r?\n/.test(text.trim())) return;
    const c = itemCtx(e.target);
    if (!c) return;
    e.preventDefault();
    const lines = text.split(/\r?\n/).map(parseLine).filter((l) => l.text);
    const ta = e.target;
    const before = ta.value.slice(0, ta.selectionStart);
    const after = ta.value.slice(ta.selectionEnd);
    const first = lines.shift();
    c.item.text = before + first.text;
    if (!before && !after) c.item.done = first.done;
    const added = lines.map((l) => ({ id: uid(), text: l.text, done: l.done }));
    const last = added.length ? added[added.length - 1] : c.item;
    const caret = last.text.length;
    last.text += after;
    c.n.items.splice(c.idx + 1, 0, ...added);
    touch(c.n);
    renderItems(last.id, caret);
  });

  els.items.addEventListener('click', (e) => {
    if (e.target.closest('.clear-checked, .item-del, .add-item') && !canEdit()) { e.preventDefault(); return; }
    if (e.target.closest('.clear-checked')) {
      e.preventDefault(); // don't also open/close the checked group
      const n = cur();
      if (!n) return;
      const before = n.items;
      const removed = before.filter((i) => i.done);
      n.items = before.filter((i) => !i.done);
      touch(n);
      renderItems();
      showNotice(`Deleted ${removed.length} checked`, () => {
        // Put the deleted items back where they were, keeping any edits made since.
        const now = new Map(n.items.map((i) => [i.id, i]));
        const back = before.map((i) => now.get(i.id) || (removed.includes(i) ? i : null)).filter(Boolean);
        const added = n.items.filter((i) => !before.some((b) => b.id === i.id));
        n.items = [...back, ...added];
        touch(n);
        if (ed.id === n.id) renderItems();
        renderGrid();
      });
    } else if (e.target.closest('.item-del')) {
      const c = itemCtx(e.target);
      if (!c) return;
      c.n.items.splice(c.idx, 1);
      touch(c.n);
      renderItems();
    } else if (e.target.closest('.add-item')) {
      const n = cur();
      const blank = blankBottom(n);
      if (blank) {
        els.items.querySelector(`.item-row[data-id="${CSS.escape(blank.id)}"] textarea`)?.focus();
        return;
      }
      const ni = { id: uid(), text: '', done: false };
      // Put it after the last unchecked item so it shows at the end of the open list.
      let at = -1;
      n.items.forEach((i, k) => { if (!i.done) at = k; });
      n.items.splice(at + 1, 0, ni);
      touch(n);
      renderItems(ni.id);
    }
  });

  // ---- editor toolbar ----
  for (const [key, label] of COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.dataset.color = key;
    b.title = label;
    b.setAttribute('aria-label', label);
    els.palette.append(b);
  }
  function hidePanels() {
    els.palette.hidden = els.emojiPanel.hidden = true;
    els.colorBtn.setAttribute('aria-expanded', 'false');
    els.emojiBtn.setAttribute('aria-expanded', 'false');
  }
  els.colorBtn.addEventListener('click', () => {
    const show = els.palette.hidden;
    hidePanels();
    els.palette.hidden = !show;
    els.colorBtn.setAttribute('aria-expanded', String(show));
  });

  // ---- emoji (desktop only; phones have their own emoji keyboard) ----
  const EMOJI = ('😀 😃 😄 😁 😆 😅 😂 🤣 🙂 😉 😊 😇 🥰 😍 😘 😋 😛 😜 🤪 🤗 🤔 🤨 😐 😑 😶 🙄 😏 😬 😌 😴 ' +
    '😎 🤓 🥳 😕 😟 🙁 😮 😲 😳 🥺 😢 😭 😱 😤 😡 🤯 🤒 🤢 🤮 🤧 ' +
    '👍 👎 👌 ✌️ 🤞 👏 🙌 🙏 💪 👋 👉 👈 👆 👇 ✋ 🤝 👀 🧠 ' +
    '❤️ 🧡 💛 💚 💙 💜 🖤 💔 💯 ✨ ⭐ 🌟 🔥 💥 💡 ⚡ ☀️ 🌙 🌈 ☔ ❄️ 🌸 🌻 🌳 🍀 ' +
    '✅ ☑️ ✔️ ❌ ❗ ❓ ⚠️ 🚫 ➡️ ⬅️ ⬆️ ⬇️ 🔁 ➕ ➖ 📌 📍 🔔 🔑 🔒 ' +
    '📅 ⏰ ⏳ 📝 📋 📎 ✏️ 📚 📖 💼 📁 📧 📞 💻 📱 🖨️ 🛒 🎁 🎉 🎂 🏆 🎯 💰 💳 ' +
    '🏠 🏢 🚗 ✈️ 🚀 🏖️ 🍎 🍌 🍕 🍔 🥗 🍰 ☕ 🍺 🍷 🐶 🐱 🐻 🐼 🦊 🐝 🐞 ⚽ 🏀 🎵 🎮').split(' ');
  for (const em of EMOJI) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'emoji';
    b.textContent = em;
    b.setAttribute('aria-label', em);
    els.emojiPanel.append(b);
  }
  // Remember the field being typed in, so a clicked emoji goes there.
  els.dlg.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t === els.title || t === els.text || t.closest?.('.item-row')) {
      ed.lastField = t.closest?.('.item-row') ? { item: t.closest('.item-row').dataset.id } : { el: t };
    }
  });
  function emojiTarget() {
    const n = cur();
    const f = ed.lastField;
    if (f?.el) return f.el;
    const sel = (id) => els.items.querySelector(`.item-row[data-id="${CSS.escape(id)}"] textarea`);
    if (f?.item && sel(f.item)) return sel(f.item);
    if (n.type !== 'list') { els.text.setSelectionRange(els.text.value.length, els.text.value.length); return els.text; }
    const open = n.items.filter((i) => !i.done);
    const last = open[open.length - 1];
    const ta = last && sel(last.id);
    if (ta) ta.setSelectionRange(ta.value.length, ta.value.length);
    return ta;
  }
  // Keep the caret in the note while clicking the emoji button and picker.
  for (const el of [els.emojiBtn, els.emojiPanel]) el.addEventListener('mousedown', (e) => e.preventDefault());
  els.emojiBtn.addEventListener('click', () => {
    const show = els.emojiPanel.hidden;
    hidePanels();
    els.emojiPanel.hidden = !show;
    els.emojiBtn.setAttribute('aria-expanded', String(show));
  });
  els.emojiPanel.addEventListener('click', (e) => {
    const b = e.target.closest('.emoji');
    if (!b || !cur() || !canEdit()) return;
    const ta = emojiTarget();
    if (!ta) return;
    replaceText(ta, ta.selectionStart, ta.selectionEnd, b.textContent);
  });

  // ---- move to another tab ----
  els.moveBtn.addEventListener('click', () => {
    const n = cur();
    if (!n || !canEdit()) return;
    const from = tabOf(n);
    const others = liveTabs().filter((t) => t.id !== from);
    openMenu(els.moveBtn, others.map((t) => ({
      label: t.name,
      color: t.color,
      fn: () => {
        n.tab = t.id;
        touch(n);
        renderGrid();
        showNotice(`Moved to ${t.name}`, () => { n.tab = from; touch(n); renderGrid(); });
      },
    })));
  });
  els.palette.addEventListener('click', (e) => {
    const s = e.target.closest('.swatch');
    const n = cur();
    if (!s || !n || !canEdit()) return;
    n.color = s.dataset.color;
    touch(n);
    renderEditor();
  });

  els.pinBtn.addEventListener('click', () => {
    const n = cur();
    if (!n || !canEdit()) return;
    n.pinned = !n.pinned;
    touch(n);
    renderEditor();
  });

  els.convertBtn.addEventListener('click', () => {
    const n = cur();
    if (!n || !canEdit()) return;
    if (n.type === 'text') {
      const items = n.text.split(/\r?\n/).map(parseLine).filter((l) => l.text)
        .map((l) => ({ id: uid(), text: l.text, done: l.done }));
      n.items = items.length ? items : [{ id: uid(), text: '', done: false }];
      n.text = '';
      n.type = 'list';
      touch(n);
      renderEditor(n.items.find((i) => !i.done)?.id);
    } else {
      n.text = n.items.filter((i) => i.text.trim()).map((i) => (i.done ? '☑ ' : '') + i.text).join('\n');
      n.items = [];
      n.type = 'text';
      touch(n);
      renderEditor();
      requestAnimationFrame(() => autosize(els.text));
    }
  });

  els.copyBtn.addEventListener('click', async () => {
    const n = cur();
    if (!n) return;
    const body = n.type === 'list'
      ? n.items.filter((i) => i.text.trim()).map((i) => (i.done ? '☑ ' : '☐ ') + i.text).join('\n')
      : n.text;
    const text = [n.title.trim(), body.trim()].filter(Boolean).join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied to clipboard');
    } catch {
      toast('Copy failed — your browser blocked clipboard access');
    }
  });

  els.deleteBtn.addEventListener('click', () => {
    const n = cur();
    if (!n || !canEdit()) return;
    if (isEmpty(n)) { n.deleted = true; touch(n); closeEditor(true); return; } // nothing worth keeping
    n.trashed = Date.now();
    touch(n);
    closeEditor(true);
    toast(`${n.type === 'list' ? 'List' : 'Note'} moved to Trash`, { label: 'Undo', fn: () => { delete n.trashed; touch(n); renderGrid(); } });
  });

  els.doneBtn.addEventListener('click', closeEditor);

  // ---------- editor bar notice (stays a few minutes, next to the trash icon) ----------
  function showNotice(msg, fn, label = 'Undo') {
    els.noticeMsg.textContent = msg;
    els.noticeBtn.textContent = label;
    els.noticeBtn.hidden = !fn;
    noticeAction = fn;
    els.notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(hideNotice, 3 * 60 * 1000);
  }
  function hideNotice() {
    lockNoticeShown = false;
    clearTimeout(noticeTimer);
    els.notice.hidden = true;
    noticeAction = null;
  }
  els.noticeBtn.addEventListener('click', () => {
    const fn = noticeAction;
    hideNotice();
    fn?.();
  });
  // While signed out the open note is read only; say so in the editor bar.
  let lockNoticeShown = false;
  function showLockNotice() {
    if (!loggedIn()) {
      showNotice('Read only', CONFIGURED ? () => authRedirect(true) : null, 'Sign in to edit');
      lockNoticeShown = true;
    } else if (lockNoticeShown) {
      hideNotice();
    }
  }

  // ---------- toast ----------
  const popoverOK = typeof els.toast.showPopover === 'function';
  if (!popoverOK) els.toast.hidden = true;
  let toastTimer = null;
  let toastAction = null;
  function toast(msg, action) {
    els.toastMsg.textContent = msg;
    toastAction = action?.fn || null;
    els.toastBtn.hidden = !action;
    els.toastBtn.textContent = action?.label || '';
    if (popoverOK) {
      // Re-showing moves it to the top of the stack, above an open dialog.
      if (els.toast.matches(':popover-open')) els.toast.hidePopover();
      els.toast.showPopover();
    } else {
      els.toast.hidden = false;
      els.toast.classList.add('shown');
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, action ? 6000 : 2500);
  }
  function hideToast() {
    if (popoverOK) { if (els.toast.matches(':popover-open')) els.toast.hidePopover(); }
    else { els.toast.hidden = true; els.toast.classList.remove('shown'); }
    toastAction = null;
  }
  els.toastBtn.addEventListener('click', () => {
    const fn = toastAction;
    hideToast();
    fn?.();
  });

  // ---------- shared links ----------
  // Turns what another app shared into one line, e.g. "Page title https://…".
  function shareLine({ title, text, url }) {
    const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/;
    const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
    title = oneLine(title);
    text = oneLine(text);
    url = oneLine(url) || text.match(URL_RE)?.[0] || title.match(URL_RE)?.[0] || '';
    if (!url) return text || title;
    // Apps that put the link inside the text usually write a useful description around it.
    if (text.includes(url) && text !== url) return text;
    const label = title && !URL_RE.test(title) ? title : text && !URL_RE.test(text) ? text : '';
    return label ? `${label} ${url}` : url;
  }

  const isToDo = (n) => live(n) && n.title.replace(/\s+/g, ' ').trim().toLowerCase() === 'to do';

  // Adds shared links to the bottom of the note or list titled "To do", creating the list if needed.
  function applyPendingShares() {
    const pending = store.get('pendingShares', []);
    if (!pending.length) return;
    // Kept until you sign in; they're added then.
    if (!canEdit()) return;
    store.del('pendingShares');
    const lines = pending.map(shareLine).filter(Boolean);
    if (!lines.length) return;

    let n = state.notes.filter(isToDo).sort((a, b) => b.updated - a.updated)[0];
    if (!n) {
      const now = Date.now();
      n = normNote({ id: uid(), type: 'list', title: 'To do', tab: curTab().id, created: now, updated: now, items: [] });
      state.notes.push(n);
    }
    if (n.type === 'list') {
      // At the end of the unchecked items, which is the bottom of the list as you see it.
      let at = -1;
      n.items.forEach((i, k) => { if (!i.done) at = k; });
      // Fill a blank last item instead of leaving it above the new one.
      if (at >= 0 && !n.items[at].text.trim()) n.items.splice(at--, 1);
      n.items.splice(at + 1, 0, ...lines.map((text) => ({ id: uid(), text, done: false })));
    } else {
      const body = n.text.replace(/\s+$/, '');
      n.text = (body ? body + '\n' : '') + lines.join('\n');
    }
    touch(n);
    renderGrid();
    const id = n.id;
    toast(`Added to ${n.title.trim() || 'To do'}`, { label: 'Open', fn: () => openEditor(id) });
  }

  // ---------- wiring ----------
  els.newNote.addEventListener('click', () => newNote('text'));
  els.newList.addEventListener('click', () => newNote('list'));
  els.trashBtn.addEventListener('click', openTrash);
  els.trashBack.addEventListener('click', closeTrash);
  els.trashEmpty.addEventListener('click', () => {
    const items = state.notes.filter((n) => n.trashed && !n.deleted);
    if (!items.length) return;
    if (!canEdit()) return;
    if (!confirm(`Delete ${items.length} item${items.length === 1 ? '' : 's'} in Trash forever? This can't be undone.`)) return;
    for (const n of items) destroy(n);
    renderGrid();
  });
  els.search.addEventListener('input', () => { state.query = els.search.value; renderGrid(); });
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.search.value) {
      els.search.value = '';
      state.query = '';
      renderGrid();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (els.dlg.open || els.actions.hidden || !loggedIn() || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    if (e.key === '/') { e.preventDefault(); els.search.focus(); }
    else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); newNote('text'); }
    else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); newNote('list'); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (state.dirty) sync(); // try to save before the app is put away
    } else if (Date.now() - state.lastSync > 10_000) {
      sync();
      renderGrid();
    }
  });
  window.addEventListener('online', () => sync());
  // Back from Google's page via the Back button (page restored from cache): try again later.
  window.addEventListener('pageshow', (e) => { if (e.persisted) { renderAuth(); sync(); } });
  window.addEventListener('offline', () => setStatus('Offline — changes are kept on this device', false, true));
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (tokenValid()) sync();
    else if (!syncing) refreshAuthIfSafe({ idleMs: 20_000 }); // signed out an hour later: renew while idle
    purgeTrash();
    if (!els.dlg.open) renderGrid(); // refresh "Edited … ago"
    else if (ed.id) els.edTime.textContent = 'Edited ' + ago(cur()?.updated || Date.now());
  }, POLL_MS);

  // Another tab or window of the app on this device saved notes: pick them up.
  window.addEventListener('storage', (e) => {
    if (!['qn.notes', 'qn.tabs'].includes(e.key) || !e.newValue) return;
    try {
      if (e.key === 'qn.tabs') state.tabs = merge(state.tabs, normTabs(JSON.parse(e.newValue)));
      else state.notes = merge(state.notes, normList(JSON.parse(e.newValue)));
      afterRemoteChange();
    } catch { /* ignore */ }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(console.error));
  }

  document.getElementById('version').textContent = 'v' + (window.APP_VERSION ?? '?');

  purgeTrash();
  renderTabs();
  renderGrid();
  renderAuth();
  // Add shared links after the first sync, so they go into the latest copy of "To do"
  // (and don't create a second one). Offline or signed out, they're added straight away.
  sync().finally(() => { if (!redirecting) applyPendingShares(); });
})();
