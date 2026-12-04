// Side panel: reads recording data from IndexedDB, sends commands to the worker, renders views (docs/spec/ui-ux.md).
// Captured values are untrusted: rendered with textContent only (via h()).
import { listSessions, bySession, countBySession, DEFAULT_SETTINGS } from './lib/store.js';
import { BUILT_IN_PATTERNS } from './lib/parse.js';
import { icon } from './lib/icons.js';
import { parseCurl, fetchNames, adobeName } from './lib/adobe.js';
import { buildReport } from './lib/report.js';
import { OPS, matchesProfile, ruleText, validateRules } from './lib/match.js';

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' });
const fmtTime = (ms) => timeFmt.format(ms);
const fmtShort = (ms) => fmtTime(ms).slice(0, 8);
function fmtDur(ms) {
  const a = Math.abs(ms), sign = ms < 0 ? '−' : '+';
  if (a < 1000) return `${sign}<1 s`;
  if (a < 60000) return `${sign}${(a / 1000).toFixed(1)} s`;
  return `${sign}${Math.floor(a / 60000)} min ${Math.round((a % 60000) / 1000)} s`;
}
const clock = (ms) => [3600000, 60000, 1000].map((d, i) => String(Math.floor(ms / d) % (i ? 60 : 100)).padStart(2, '0')).join(':');
const hostPath = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u; } };
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* storage unavailable */ } };
const plain = (v) => (v && typeof v === 'object' ? v.resolved ?? v.raw : v);
const fileSafe = (s) => s.replace(/\W+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'session';

async function send(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (!r?.ok) throw new Error(r?.error ?? 'The extension did not respond.');
  return r;
}

// ---------- state ----------
const S = {
  rec: { active_session_id: null, status: null }, health: null, permission: false, banner: null,
  settings: structuredClone(DEFAULT_SETTINGS), profiles: [],
  sessions: [], viewedId: lsGet('aajr.viewed'), session: null, events: [], tabs: new Map(), requests: new Map(), navs: [],
  view: lsGet('aajr.view') ?? 'live', settingsOpen: false,
  onlyMatching: true, search: '', warningsOnly: false, pageHost: '', server: '', callType: '', journeyFocus: '', journeyGroup: 'merged', collapseNonPage: false,
  editingProfile: null, expanded: null, openGroups: new Set(JSON.parse(lsGet('aajr.groups') ?? '["overview","events","variables"]')),
  autoScroll: true, renaming: null,
};
// Column layout (one column per hit, left to right): default in the DevTools tab (?layout=horizontal), switchable per surface.
const LAYOUT_CTX = new URLSearchParams(location.search).get('layout') ?? 'panel';
S.showDelta = lsGet('aajr.delta') === '1';
S.revealed = new Set(); // kinds whose hidden variables are currently shown in the expanded lists
S.openGroupsH = new Set(JSON.parse(lsGet('aajr.groupsH') ?? '[]'));
const layoutPref = lsGet('aajr.layout.' + LAYOUT_CTX);
S.layout = ['rows', 'columns', 'matrix'].includes(layoutPref) ? layoutPref : LAYOUT_CTX === 'horizontal' ? 'columns' : 'rows';
S.horizontal = S.layout !== 'rows'; // columns and matrix both lay hits out left to right
S.matrix = S.layout === 'matrix';
S.baseline = null; // compare matrix: event_id of the baseline hit
S.cmpMode = 'all'; // matrix: 'all' rows | 'changes' (rows with any change) | 'actual' (rows with a changed value; not set is no change)
S.navRows = lsGet('aajr.navrows') !== '0'; // page load / SPA route rows and separators
S.tabLabels = lsGet('aajr.tablabels') !== '0'; // column layout: tab names as vertical text on the separators
S.splitLevels = lsGet('aajr.split') === '1'; // matrix: variables only page views set on top
const NO_TAB = { badge: 'BG', title: 'No tab (background request)' };
const tabOf = (e) => S.tabs.get(e.tab_id) ?? NO_TAB;
const profile = () => S.profiles.find((p) => p.profile_id === S.settings.active_filter_profile_id) ?? null;
const activeSession = () => S.sessions.find((s) => s.session_id === S.rec.active_session_id) ?? null;
const isActiveView = () => S.session && S.session.session_id === S.rec.active_session_id;
const healthNow = () => (S.health && S.health.session_id === S.rec.active_session_id ? S.health : null);
const warnings = () => S.events.filter((e) => e.parse_status !== 'complete').length + (isActiveView() ? (healthNow()?.storage_errors ?? 0) : 0);

async function loadConfig() {
  const r = await chrome.storage.local.get(['recordingState', 'settings', 'filterProfiles', 'health', 'adobeNames']);
  S.rec = r.recordingState ?? { active_session_id: null, status: null };
  S.settings = { ...structuredClone(DEFAULT_SETTINGS), ...r.settings };
  S.profiles = r.filterProfiles ?? [];
  S.health = r.health ?? null;
  S.names = r.adobeNames ?? null;
  S.permission = await chrome.permissions.contains({ origins: ['<all_urls>'] });
}
// Adobe friendly name for a decoded variable (ADR-0010), or null when not loaded / switched off.
const nameOf = (kind, name) => (S.settings.show_names === false ? null : adobeName(S.names, kind, name));
const nameTag = (kind, name) => { const n = nameOf(kind, name); return n ? h('span', { class: 'aname' }, n) : null; };
const saveSettings = (patch) => { Object.assign(S.settings, patch); return chrome.storage.local.set({ settings: S.settings }); };

// Live view state survives panel reloads and browser restarts (T-017); per-viewer convenience, so localStorage.
const VIEW_KEYS = ['onlyMatching', 'search', 'warningsOnly', 'pageHost', 'server', 'callType', 'journeyFocus', 'journeyGroup', 'collapseNonPage'];
function saveViewState() {
  lsSet('aajr.viewState', JSON.stringify({
    ...Object.fromEntries(VIEW_KEYS.map((k) => [k, S[k]])),
    collapsed: [...(S.collapsed ?? [])], openRuns: [...(S.openRuns ?? [])],
  }));
}
function loadViewState() {
  let v;
  try { v = JSON.parse(lsGet('aajr.viewState') ?? 'null'); } catch { v = null; }
  if (!v || typeof v !== 'object') return false;
  for (const k of VIEW_KEYS) if (typeof v[k] === typeof S[k]) S[k] = v[k];
  if (Array.isArray(v.collapsed)) S.collapsed = new Set(v.collapsed);
  if (Array.isArray(v.openRuns)) S.openRuns = new Set(v.openRuns);
  return true;
}

async function loadSessions() {
  S.sessions = (await listSessions()).sort((a, b) => b.started_at - a.started_at);
  if (!S.sessions.some((s) => s.session_id === S.viewedId)) S.viewedId = S.rec.active_session_id ?? S.sessions[0]?.session_id ?? null;
  lsSet('aajr.viewed', S.viewedId);
}

async function sessionData(id) {
  const [events, tabs, requests, navs, shots, logs] = await Promise.all(['events', 'tabs', 'requests', 'navigations', 'screenshots', 'logs'].map((st) => bySession(st, id)));
  shots.sort((a, b) => a.timestamp - b.timestamp);
  logs.sort((a, b) => a.timestamp - b.timestamp);
  events.sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  tabs.sort((a, b) => a.created_at - b.created_at);
  let n = 0;
  const tabMap = new Map(tabs.map((t) => [t.tab_id, t.browser_tab_id < 0 ? { ...t, ...NO_TAB } : { ...t, badge: `T${++n}`, title: t.title ?? t.current_url ?? `Tab ${t.browser_tab_id}` }]));
  navs.sort((a, b) => a.started_at - b.started_at);
  return { events, tabs: tabMap, requests: new Map(requests.map((r) => [r.capture_id, r])), navs, shots, logs };
}

// ---------- screenshots (T-013) ----------
let modKey = false;
addEventListener('keydown', (ev) => { if (ev.key === 'Meta' || ev.key === 'Control') modKey = true; });
addEventListener('keyup', (ev) => { if (ev.key === 'Meta' || ev.key === 'Control') modKey = false; });
addEventListener('blur', () => { modKey = false; });
const shotUrls = new Map();
const shotUrl = (shot) => { if (!shotUrls.has(shot.shot_id)) shotUrls.set(shot.shot_id, URL.createObjectURL(shot.image)); return shotUrls.get(shot.shot_id); };
// Latest screenshot of the same tab taken at or before the hit (a click's shot is taken before the page reacts).
function shotFor(e) {
  // A page view has its own shot, taken after the hit; older recordings fall back to the latest earlier shot.
  const own = e.hit_type === 'page_view' ? (S.shots ?? []).find((x) => x.for_capture === e.capture_id) : null;
  if (own) return own;
  let found = null;
  for (const x of S.shots ?? []) { if (x.timestamp > e.timestamp) break; if (x.tab_id === e.tab_id) found = x; }
  return found;
}
// Bright ring at the click position, only on click hits (a page view may fall back to an earlier click's shot).
function clickMark(shot, e) {
  if (!shot.click || !e.hit_type.startsWith('link')) return null;
  const m = h('span', { class: 'click-mark', role: 'img', 'aria-label': 'Click position' });
  m.style.left = `${shot.click.x * 100}%`;
  m.style.top = `${shot.click.y * 100}%`;
  return m;
}
function shotCell(e) {
  const shot = shotFor(e);
  if (!shot) return h('div', { class: 'shot empty' });
  const img = h('img', { src: shotUrl(shot), alt: `Screenshot ${fmtShort(shot.timestamp)}`, loading: 'lazy' });
  img.addEventListener('mouseenter', () => {
    const p = $('#shot-preview');
    p.replaceChildren(h('div', { class: 'shot-big' }, h('img', { src: img.src, alt: '' }), clickMark(shot, e)), h('span', { class: 'muted' }, `Screenshot ${fmtShort(shot.timestamp)}`));
    p.hidden = false;
    const r = img.getBoundingClientRect();
    p.style.top = `${Math.max(4, Math.min(r.top, innerHeight - p.offsetHeight - 4))}px`;
  });
  img.addEventListener('mouseleave', () => { $('#shot-preview').hidden = true; });
  return h('div', { class: 'shot' }, img, clickMark(shot, e));
}

async function loadViewed() {
  S.session = S.sessions.find((s) => s.session_id === S.viewedId) ?? null;
  if (!S.session) { Object.assign(S, { events: [], tabs: new Map(), requests: new Map(), navs: [], shots: [], logs: [] }); return; }
  Object.assign(S, await sessionData(S.viewedId));
  // Object URLs for screenshot Blobs are cached by shot id and released when they are no longer loaded.
  const ids = new Set(S.shots.map((x) => x.shot_id));
  for (const [id, url] of shotUrls) if (!ids.has(id)) { URL.revokeObjectURL(url); shotUrls.delete(id); }
}

async function viewSession(id, view) {
  S.viewedId = id;
  lsSet('aajr.viewed', id);
  Object.assign(S, { expanded: null, warningsOnly: false, autoScroll: true });
  setBaseline(null);
  await loadViewed();
  if (view) setView(view); else renderAll();
}

// ---------- header ----------
let tick;
function renderHeader() {
  const hdr = $('#hdr');
  const active = activeSession();
  const status = S.rec.status ?? 'none';
  const st = { recording: ['● Recording', 'recording'], paused: ['❚❚ Paused', ''], none: ['○ Not recording', ''] }[status];
  const iconBtn = (name, label, onclick, extra = {}) => h('button', { type: 'button', 'aria-label': label, title: label, onclick, ...extra }, icon(name));
  const btns = [], jbtns = [];
  if (status === 'none') btns.push(h('button', { type: 'button', class: 'primary', onclick: startRecording }, 'Start recording'));
  if (status === 'recording') btns.push(iconBtn('pause', 'Pause', () => command({ cmd: 'pause' })));
  if (status === 'paused') btns.push(iconBtn('play', 'Resume', () => command({ cmd: 'resume' })));
  if (status !== 'none') btns.push(iconBtn('stop', 'Stop', () => command({ cmd: 'stop' }, 'Recording stopped. Data is kept in Sessions.')));
  if (status !== 'none') btns.push(iconBtn('plus', 'New: stop this recording and start a new one', startRecording));
  if (status !== 'none') {
    const open = active?.journeys?.at(-1)?.to === null ? active.journeys.at(-1) : null;
    const label = open ? `End ${open.name}; recording continues` : 'Journey: mark the start of a journey; recording continues';
    jbtns.push(h('button', { type: 'button', class: open ? 'journey-on' : '', 'aria-pressed': String(!!open), 'aria-label': label, title: label,
      onclick: () => command({ cmd: 'journey' }, open ? `${open.name} ended.` : 'Journey started.') }, icon('flag'), open ? ` End ${open.name}` : null));
    if (open) jbtns.push(iconBtn('edit', `Rename ${open.name}`, (ev) => renameJourney(ev.currentTarget, active.session_id, open)));
  }
  const actions = S.session ? h('span', { class: 'rec-btns' },
    iconBtn('filter-off', 'Clear all filters', clearFilters, { id: 'clear-filters', class: 'clear-filters', disabled: !isFiltered() }),
    iconBtn('trash', 'Delete all hits of this recording (cannot be undone)', clearHits, { disabled: !S.events.length }),
    iconBtn('download', 'Export an HTML report of the shown hits (current filters and journey focus)', exportReport, { disabled: !S.events.length })) : null;

  const viewing = S.session && !isActiveView()
    ? h('div', { class: 'viewing' }, `Viewing: ${S.session.name} (${S.session.status}) `,
      active ? h('button', { type: 'button', class: 'link', onclick: () => viewSession(active.session_id) }, 'Show active recording') : null)
    : null;

  const banners = [];
  if (S.banner) banners.push(S.banner);
  const hl = healthNow();
  if (hl?.storage_errors) banners.push({ text: `Could not save hits (storage full or unavailable). ${hl.storage_errors} hits were dropped. Export and delete old recordings in Sessions.`, action: ['Open Sessions', () => setView('sessions')] });
  if (hl?.capture_errors) banners.push({ text: 'Capture error: some requests may be missing. Details in the extension console.', action: null });
  if (status !== 'none' && !S.permission) banners.push({ text: 'All-sites access was removed: nothing is captured. Recording needs access to all sites, because tracking servers can be on any domain.', action: ['Grant access', requestPermission] });

  // Recording controls live at the top of the Live tab; banners show on every tab.
  const live = S.view === 'live' && !S.settingsOpen;
  hdr.replaceChildren(...[
    live && h('div', { class: 'controls' },
      h('span', { class: 'rec-btns' }, btns),
      jbtns.length ? h('span', { class: 'rec-btns' }, jbtns) : null,
      h('span', { class: 'seg-btns', role: 'group', 'aria-label': 'Layout' }, [['rows', 'layout-rows', 'One row per hit'], ['columns', 'layout-columns', 'One column per hit, left to right'], ['matrix', 'layout-matrix', 'Compare: variables as rows, hits as columns']]
        .map(([l, ic, title]) => h('button', { type: 'button', 'aria-label': title, 'aria-pressed': String(S.layout === l), title, onclick: () => setLayout(l) }, icon(ic)))),
      actions,
      iconBtn('gear', 'Settings and sessions', () => { S.settingsOpen = true; S.editingProfile = null; renderAll(); }, { class: 'gear-btn' })),
    live && sect('opts', 'Options', h('div', { class: 'checks' },
      h('label', { title: 'Show the time since the previous hit' }, h('input', { type: 'checkbox', checked: S.showDelta, onchange: (e) => { S.showDelta = e.target.checked; lsSet('aajr.delta', S.showDelta ? '1' : null); renderLiveList(); } }), ' Durations'),
      h('label', { title: 'Screenshot the tab on every click or key press while recording' },
        h('input', { type: 'checkbox', checked: !!S.settings.screenshots, onchange: (e) => saveSettings({ screenshots: e.target.checked }) }), ' Screenshot'),
      h('label', { title: 'Switch Adobe Launch debug mode on in the page and show its messages with each hit (window and details: Settings > Adobe Launch)' },
        h('input', { type: 'checkbox', checked: !!S.settings.launch_debug, onchange: (e) => saveSettings({ launch_debug: e.target.checked }).then(rerenderView) }), ' Launch debug'),
      h('details', { class: 'sub', open: true }, h('summary', {}, 'Show in hit details:'),
        h('div', { class: 'checks' },
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('overview') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('overview'), 1) : h.includes('overview') || h.push('overview'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Overview'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('events') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('events'), 1) : h.includes('events') || h.push('events'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Events'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('variables') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('variables'), 1) : h.includes('variables') || h.push('variables'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Variables'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('products') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('products'), 1) : h.includes('products') || h.push('products'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Products'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('ids') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('ids'), 1) : h.includes('ids') || h.push('ids'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Visitor IDs'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('xdm') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('xdm'), 1) : h.includes('xdm') || h.push('xdm'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' XDM'),
          h('label', {}, h('input', { type: 'checkbox', checked: !(S.settings.hide_detail_sections?.includes('raw') ?? false), onchange: (e) => { const h = S.settings.hide_detail_sections ?? []; e.target.checked ? h.splice(h.indexOf('raw'), 1) : h.includes('raw') || h.push('raw'); saveSettings({ hide_detail_sections: h }).then(rerenderView); } }), ' Raw request'))),
      h('label', { title: 'Show the page load and SPA route rows between hits' }, h('input', { type: 'checkbox', checked: S.navRows, onchange: (e) => { S.navRows = e.target.checked; lsSet('aajr.navrows', S.navRows ? null : '0'); renderLiveList(); } }), ' Navigation rows'),
      S.horizontal && !S.matrix ? h('label', { title: 'Show the tab name on the separator between tabs; off leaves a thick line' }, h('input', { type: 'checkbox', checked: S.tabLabels, onchange: (e) => { S.tabLabels = e.target.checked; lsSet('aajr.tablabels', S.tabLabels ? null : '0'); renderLiveList(); } }), ' Tab labels') : null,
      h('label', {}, h('input', { type: 'checkbox', checked: S.collapseNonPage, onchange: (e) => { S.collapseNonPage = e.target.checked; renderLiveList(); } }), ' Collapse Non-Page View Events')),
      S.horizontal && S.matrix ? mxOptions() : null),
    live && viewing,
    ...banners.map((b) => h('div', { class: 'banner error', role: 'alert' }, h('span', {}, b.text),
      b.action ? h('div', { class: 'actions' }, h('button', { type: 'button', onclick: b.action[1] }, b.action[0])) : null)),
  ].filter(Boolean));
  renderFooter();
}

// Footer: hit counts above the recording status.
function renderFooter() {
  const ftr = $('#ftr');
  const live = S.view === 'live' && !S.settingsOpen;
  if (!live) { ftr.replaceChildren(); return; }
  const status = S.rec.status ?? 'none';
  const st = { recording: ['● Recording', 'recording'], paused: ['❚❚ Paused', ''], none: ['○ Not recording', ''] }[status];
  const total = S.events.length, w = warnings();
  const count = S.shown?.filtered ? `${S.shown.n}/${total}` : `${total} hits`;
  ftr.replaceChildren(
    S.session ? h('div', { class: 'counts' }, h('span', {}, `${count} · ${S.tabs.size} tabs`),
      w ? h('button', { type: 'button', class: 'warnbtn', 'aria-pressed': String(S.warningsOnly), title: 'Show only hits with decoding warnings', onclick: () => { S.warningsOnly = !S.warningsOnly; setView('live'); } }, icon('warn'), ` ${w}`) : null) : null,
    h('div', { class: 'status ' + st[1], role: 'status' }, st[0]));
}
const isFiltered = () => !!(profile() || S.search || S.warningsOnly || S.pageHost || S.server || S.callType || S.journeyFocus);

const MX_MODES = [['all', 'All rows', 'Show every variable'], ['changes', 'All changes', 'Only variables that differ from the baseline; not set counts as a difference'], ['actual', 'Actual changes', 'Only variables whose value differs from the baseline; hits that do not set it are ignored']];
// Compare options live in the left column; matrixView refreshes them with the baseline state.
function mxOptions() {
  const { base = false, changed = 0 } = S.mxState ?? {};
  return h('div', { class: 'mx-opts', id: 'mx-opts' },
    h('span', { class: 'mx-modes', id: 'mx-modes', role: 'radiogroup', 'aria-label': 'Show', hidden: !base }, MX_MODES.map(([v, l, title]) => h('label', { title },
      h('input', { type: 'radio', name: 'cmp-mode', value: v, checked: S.cmpMode === v, onchange: () => { S.cmpMode = v; renderLiveList(); } }), ` ${l}`))),
    h('label', { title: 'Variables that only page views set on top, the ones clicks set below' },
      h('input', { type: 'checkbox', checked: S.splitLevels, onchange: (ev) => { S.splitLevels = ev.target.checked; lsSet('aajr.split', S.splitLevels ? '1' : null); renderLiveList(); } }), ' Page level on top'),
    h('span', { class: 'muted', id: 'mx-info' }, base ? `${changed} changed` : ''));
}
function refreshMxOptions() {
  const { base, changed } = S.mxState;
  for (const r of document.querySelectorAll('#mx-opts input[name="cmp-mode"]')) r.checked = r.value === S.cmpMode;
  const modes = $('#mx-modes');
  if (modes) modes.hidden = !base;
  const info = $('#mx-info');
  if (info) info.textContent = base ? `${changed} changed` : '';
}

// Collapsible block of the control area; the state is remembered per block.
function sect(id, title, ...kids) {
  const d = h('details', { class: 'sect', id: 'sect-' + id, open: lsGet('aajr.sect.' + id) !== '0' }, h('summary', {}, title), ...kids);
  d.addEventListener('toggle', () => lsSet('aajr.sect.' + id, d.open ? null : '0'));
  return d;
}
function setLayout(l) {
  S.layout = l;
  S.horizontal = l !== 'rows';
  S.matrix = l === 'matrix';
  lsSet('aajr.layout.' + LAYOUT_CTX, l);
  S.autoScroll = true;
  renderHeader();
  renderLive();
}
async function requestPermission() {
  try { S.permission = await chrome.permissions.request({ origins: ['<all_urls>'] }); } catch (e) { console.error('[aajr] permission', e?.message); S.permission = false; }
  renderHeader();
  return S.permission;
}
// permissions.request needs the click's user gesture, so it runs before any dialog (ADR-0004).
async function startRecording() {
  S.banner = null;
  if (!(await requestPermission())) {
    S.banner = { text: 'Recording needs access to all sites, because tracking servers can be on any domain.', action: ['Try again', startRecording] };
    renderHeader();
    return;
  }
  const active = activeSession();
  if (active && !(await confirmDialog(`Stop "${active.name}" and start a new recording? Its data is kept.`, 'Start new'))) return;
  try {
    const r = await send({ cmd: 'start' });
    await loadConfig();
    await loadSessions();
    toast('Recording started. Closing the panel does not stop it.');
    await viewSession(r.session_id, 'live');
  } catch (e) { toast(`Could not start: ${e.message}`); }
}
async function command(msg, done) {
  try {
    await send(msg);
    if (done) toast(done);
  } catch (e) { toast(e.message); }
}

// ---------- views ----------
function setView(v) {
  S.view = v;
  lsSet('aajr.view', v);
  S.settingsOpen = false;
  renderAll();
}
// Quick jump: only outside the live view; the live view reaches it through the gear button.
const JUMPS = [['Detection', 'set-detection'], ['Privacy', 'set-privacy'], ['Permissions', 'set-permissions'], ['Filter profiles', 'set-profiles'], ['Adobe Launch', 'set-launch'], ['Adobe names', 'set-names'], ['Recordings', 'set-recordings'], ['Import / export', 'set-io']];
function renderTabs() {
  const nav = $('#tabs');
  if (S.view === 'live' && !S.settingsOpen) { nav.replaceChildren(); return; }
  const btn = (label, on, onclick, extra = {}) => h('button', { type: 'button', class: 'qj', 'aria-current': on ? 'page' : null, onclick, ...extra }, label);
  nav.replaceChildren(
    btn('← Live', false, () => setView('live')),
    btn('Sessions', !S.settingsOpen && S.view === 'sessions', () => setView('sessions')),
    ...JUMPS.map(([label, id]) => btn(label, false, () => {
      if (!S.settingsOpen) { S.settingsOpen = true; S.editingProfile = null; renderAll(); }
      document.getElementById(id)?.scrollIntoView({ block: 'start' });
    })));
}
function renderAll() {
  $('#views').classList.remove('h');
  $('#panel').classList.remove('aside');
  renderHeader();
  renderTabs();
  $('#views').scrollTop = 0;
  ({ live: renderLive, sessions: renderSessions, settings: renderSettings })[S.settingsOpen ? 'settings' : S.view]();
  updateStickyTop();
}
function empty(title, text, ...extra) { return h('div', { class: 'empty' }, h('strong', {}, title), h('span', {}, text), ...extra); }

// Color code (sidepanel.css): left border = source, chips = variable kind. Icons and colors always carry a text alternative.
const SRC = { appmeasurement: 'AppMeasurement', websdk: 'Web SDK', ga4: 'Google Analytics 4', universal: 'Universal Analytics', unknown: 'Unknown format' };
function hitIcon(e) {
  const [name, label] = {
    page_view: ['view', 'Page view'], link_custom: ['click', 'Custom link'], link_download: ['download', 'Download link'], link_exit: ['exit', 'Exit link'],
    websdk_event: ['bolt', e.event_type ?? 'Web SDK event'], ga4_event: ['bolt', e.event_type ?? 'GA4 event'], ga_event: ['bolt', e.event_type ?? 'UA hit'], unknown: ['unknown', e.request_method === 'POST' ? 'Beacon' : 'Unknown hit'],
  }[e.hit_type];
  return h('span', { class: 'hit-icon ht-' + e.hit_type.replace(/_/g, '-'), title: label, 'aria-label': label, role: 'img' }, icon(name, { size: 11, weight: 2.5 }));
}
const chip = (kind, text, title) => h('span', { class: 'chip ' + kind, title }, text);
// Clickable variable chip: opens the popover with Pin (T-005).
const varChip = (kind, name) => h('button', { type: 'button', class: `chip ${kind} chip-btn`, 'aria-haspopup': 'dialog', onclick: (ev) => openPopover(ev.currentTarget, kind, name) }, name);
function countChip(kind, prefix, obj, title) {
  const n = Object.keys(obj ?? {}).length;
  return n ? chip(kind, `${prefix} ${n}`, `${n} ${title}`) : null;
}
// Sub-row columns (events | dimensions): widths in percent, resizable by dragging the separator; kept per viewer.
let colW = (() => { try { const w = JSON.parse(lsGet('aajr.cols')); return Array.isArray(w) && w.length === 2 ? w : null; } catch { return null; } })() ?? [30, 70];
const applyColW = () => $('#views').style.setProperty('--cols', colW.map((w) => `minmax(0, ${w}fr)`).join(' '));
applyColW();
// Drag the left edge of the dimensions column in any row; boundary b sits between column b-1 and b.
function colResizer(b) {
  const handle = h('span', { class: 'col-resize', title: 'Drag to resize columns', 'aria-hidden': 'true' });
  handle.addEventListener('click', (ev) => ev.stopPropagation());
  handle.addEventListener('pointerdown', (down) => {
    down.preventDefault();
    down.stopPropagation();
    handle.setPointerCapture(down.pointerId);
    const box = handle.closest('.row-sub').getBoundingClientRect();
    const move = (ev) => {
      const left = colW.slice(0, b - 1).reduce((a, w) => a + w, 0);
      const pair = colW[b - 1] + colW[b];
      const x = Math.max(left + 1, Math.min(left + pair - 1, ((ev.clientX - box.left) / box.width) * 100));
      colW[b - 1] = x - left;
      colW[b] = pair - colW[b - 1];
      applyColW();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', () => { handle.removeEventListener('pointermove', move); lsSet('aajr.cols', JSON.stringify(colW)); }, { once: true });
  });
  return handle;
}
// Call type (T-007): Web SDK requests share one endpoint, so the type comes from the payload.
// decisioning = decisioning.* events, or non-page-view events with propositions or a personalization query;
// analytics = page views, link clicks and other events carrying AA data; other = the rest.
const CALL_TYPES = { analytics: ['Analytics tracking'], decisioning: ['Target / decisioning'], other: ['Other (identity, audience, …)'] };
function callType(e) {
  if (e.source === 'appmeasurement' || e.source === 'ga4' || e.source === 'universal') return 'analytics';
  const et = e.event_type ?? '';
  const hasAA = !!e.data?.__adobe?.analytics || Object.keys(e.evars).length > 0 || e.events.length > 0;
  // eventType decides first: sites often attach AA data to every event, including Target notifications.
  if (et.startsWith('decisioning.')) return 'decisioning';
  if (et === 'web.webpagedetails.pageViews' || et.startsWith('web.webinteraction.')) return 'analytics';
  if (e.xdm?._experience?.decisioning || personalizationQuery(e)) return 'decisioning';
  if (hasAA) return 'analytics';
  return 'other';
}
function personalizationQuery(e) {
  const b = S.requests.get(e.capture_id)?.available_body;
  if (!b?.data || b.encoding !== 'utf8') return false;
  try { return !!JSON.parse(b.data)?.query?.personalization; } catch { return false; }
}
// Row title: default page/link name, or the dimension chosen in the title picker (settings.title_field).
const TITLE_FIELDS = ['page_name', 'page_url', 'link_name', 'referrer', 'hit_type', 'tracking_server'];
function titleOf(e) {
  const f = S.settings.title_field;
  if (!f) return { text: (e.hit_type.startsWith('link') || e.source === 'ga4' || e.source === 'universal') && e.link_name ? e.link_name : e.page_name ?? '(no page name)' };
  const i = f.indexOf(':');
  const v = i < 0 ? e[f] : valueOf(e, f.slice(0, i), f.slice(i + 1));
  const label = i < 0 ? f : f.slice(i + 1);
  return v == null || v === '' ? { text: `(${label} not set)`, muted: true } : { text: String(v), label };
}
// Count pills open the matching detail group of their hit: events, variables (eVars, props, lists, hierarchies) or products.
function groupPill(el, group, e, kind) {
  el.dataset.group = group;
  el.classList.add('pill-link');
  el.setAttribute('aria-label', el.title);
  el.removeAttribute('title'); // the hover list below replaces the native tooltip
  el.addEventListener('mouseenter', () => { clearTimeout(tipT); tipT = setTimeout(() => showPillTip(el, e, kind), 120); });
  el.addEventListener('mouseleave', hidePillTip);
  return el;
}
// Hover list for a count pill: what the hit sets for that kind (all of it, hidden variables included).
let tipT;
function hidePillTip() { clearTimeout(tipT); const t = $('#pill-tip'); t.hidden = true; t.classList.remove('wide'); }
const tipRows = (e, kind) => {
  const val = (v) => { const t = String(plain(v) ?? ''); return t.length > 60 ? `${t.slice(0, 59)}…` : t; };
  return kind === 'ev' ? e.events.map((x) => [x.name, x.value != null ? `value ${x.value}` : x.serial != null ? `serial ${x.serial}` : '✓'])
    : kind === 'prod' ? e.products.map((p, i) => [null, [p.product ?? `(product ${i + 1})`, p.category, p.quantity != null ? `qty ${p.quantity}` : null, p.price != null ? `price ${p.price}` : null].filter((x) => x != null && x !== '').join(' · ')])
    : Object.entries({ evar: e.evars, prop: e.props, list: e.list_vars, hier: e.hierarchies }[kind] ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })).map(([k, v]) => [k, val(v)]);
};
const showPillTip = (anchor, e, kind) => showTipRows(anchor, kind, tipRows(e, kind));
function showTipRows(anchor, kind, rows) {
  if (!rows.length) return;
  const max = 15;
  const tip = $('#pill-tip');
  tip.replaceChildren(...rows.slice(0, max).map(([name, v]) => h('div', { class: 'tip-row' + (name && isHidden(kind, name) ? ' muted' : '') }, name ? [chip(kind, name), nameTag(kind, name), ' '] : null, h('span', {}, v))),
    rows.length > max ? h('div', { class: 'muted' }, `+${rows.length - max} more`) : null);
  placeTip(anchor);
}
function placeTip(anchor) {
  const tip = $('#pill-tip');
  tip.hidden = false;
  const r = anchor.getBoundingClientRect();
  tip.style.left = `${Math.max(4, Math.min(r.left, innerWidth - tip.offsetWidth - 4))}px`;
  tip.style.top = `${r.bottom + 4 + tip.offsetHeight > innerHeight ? Math.max(4, r.top - tip.offsetHeight - 4) : r.bottom + 4}px`;
}
// Classification separator of a set of values: the first candidate most of them contain (Adobe values often use | ; & or dots).
const SEPS = ['|', ';', '&', '>', '.'];
// URLs and numbers are never split.
const noSplit = (v) => /^-?[\d.,\s]+$/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^www\./i.test(v) || /^[\w-]+(\.[\w-]+)+(:\d+)?[/?#]/.test(v);
function sepOf(values) {
  const vals = values.filter((v) => v != null && !noSplit(v));
  return SEPS.find((c) => vals.some((v) => v.includes(c)) && vals.filter((v) => v.includes(c)).length * 2 >= vals.length) ?? null;
}
// Matrix cell hover: the value history (changes only) from the baseline on, or from the first hit without a baseline, split at the detected separator
// so the sub values line up in columns; sub values that differ from the baseline are marked.
function showCellTip(anchor, evs, cells, bi, cur) {
  const tip = $('#pill-tip');
  const steps = cells.map((v, i) => ({ v, i })).filter(({ v, i }) => i >= Math.max(bi, 0) && (i === bi || i === cur || v !== cells[i - 1]));
  const sep = sepOf(steps.map(({ v }) => v));
  const split = (v) => (v == null ? null : sep && !noSplit(v) ? v.split(sep) : [v]);
  const ref = bi < 0 ? null : split(cells[bi]);
  const width = Math.max(1, ...steps.map(({ v }) => split(v)?.length ?? 0));
  const grid = h('div', { class: 'tip-grid' });
  grid.style.gridTemplateColumns = `auto auto repeat(${width}, auto)`;
  for (const { v, i } of steps) {
    const parts = split(v);
    grid.append(h('span', { class: 'tip-mark' }, i === bi ? '⚑' : i === cur ? '▸' : ''), hitIcon(evs[i]));
    if (!parts) { grid.append(h('span', { class: 'muted', style: `grid-column: span ${width}` }, '— not set')); continue; }
    for (let k = 0; k < width; k += 1) {
      const part = parts[k];
      const differs = i !== bi && ref != null && part != null && part !== ref[k];
      grid.append(h('span', { class: 'tip-part' + (differs ? ' diff' : '') + (i === cur ? ' cur' : '') }, part == null ? '' : `${part}${k < parts.length - 1 ? sep : ''}`));
    }
  }
  tip.replaceChildren(grid);
  tip.classList.add('wide');
  placeTip(anchor);
}
function openHitGroup(id, group) {
  const set = S.horizontal ? S.openGroupsH : S.openGroups;
  set.add(group);
  lsSet(S.horizontal ? 'aajr.groupsH' : 'aajr.groups', JSON.stringify([...set]));
  if (!S.horizontal) { S.expanded = id; S.autoScroll = false; }
  rerenderView();
  updateStickyTop();
  if (!S.horizontal) focusRow(id);
}
function eventRow(e, opts = {}) {
  const tab = tabOf(e);
  const t = titleOf(e);
  const open = S.expanded === e.event_id;
  const n = (o) => Object.keys(o ?? {}).length;
  const pill = (kind, count, label, group) => (count ? groupPill(chip(kind, String(count), `${count} ${label}`), group, e, kind) : null);
  const favs = (S.settings.favorites ?? []).length > 0;
  const shots = (S.shots ?? []).length > 0;
  const ct = callType(e);
  // Line 1: icon, time, title over the full width. Line 2 (indented): events | dimensions, each followed by its favorites.
  const row = h('div', { class: `row src-${e.source} ct-${ct}` + (shots ? ' shots' : '') + (opts.match ? ' match' : '') + (open ? ' open' : ''), 'data-id': e.event_id, title: SRC[e.source],
    onclick: (ev) => {
      const g = ev.target.closest('[data-group]')?.dataset.group;
      if (g) openHitGroup(e.event_id, g);
      else if (!ev.target.closest('.title-btn, .row-main, .chip-btn, .col-resize')) toggleHit(e.event_id);
    } },
    h('div', { class: 'row-left' },
      h('div', { class: 'row-top' },
        h('button', { type: 'button', class: 'row-main meta', 'aria-expanded': String(open), onclick: () => toggleHit(e.event_id) },
          hitIcon(e),
          h('span', { class: 'sr-only' }, CALL_TYPES[ct][0]),
          h('span', { class: 'mono' }, fmtShort(e.timestamp)),
          S.journeyGroup === 'tab' ? null : h('span', { class: 'badge', title: tab.title }, tab.badge),
          h('span', { class: 'sr-only' }, SRC[e.source]),
          e.parse_status !== 'complete' ? h('span', { class: 'pstat ' + e.parse_status, title: e.parse_status }, icon(e.parse_status === 'partial' ? 'warn' : 'fail')) : null,
          opts.match ? h('span', { title: 'Matches filter' }, icon('star', { filled: true })) : null),
        h('button', { type: 'button', class: 'title-btn row-title' + (t.muted ? ' muted' : ''), title: `${t.label ? `${t.label} ` : ''}${t.text}\n\nClick to choose the dimension shown here`, 'aria-haspopup': 'dialog', onclick: (ev) => openTitlePicker(ev.currentTarget) },
          t.label ? h('span', { class: 'title-label' }, t.label) : null, t.text),
        opts.delta != null ? h('span', { class: 'delta' }, fmtDur(opts.delta)) : null),
      h('div', { class: 'row-sub' },
        h('div', { class: 'sub' }, h('span', { class: 'chips' }, pill('ev', e.events.length, 'events', 'events')), favChips(e, true)),
        h('div', { class: 'sub' }, favs ? colResizer(1) : null,
          h('span', { class: 'chips' },
            pill('evar', n(e.evars), 'eVars', 'variables'), pill('prop', n(e.props), 'props', 'variables'),
            pill('list', n(e.list_vars), 'list variables', 'variables'), pill('hier', n(e.hierarchies), 'hierarchies', 'variables'),
            e.products.length ? groupPill(chip('prod', [icon('cart', { size: 11 }), ` ${e.products.length}`], `${e.products.length} products`), 'products', e, 'prod') : null),
          favChips(e, false)))),
    shots ? shotCell(e) : null);
  return open ? [row, hitDetail(e)] : row;
}
function openTitlePicker(anchor) {
  const keys = new Set();
  for (const e of S.events) {
    for (const [kind, obj] of [['evar', e.evars], ['prop', e.props], ['list', e.list_vars], ['hier', e.hierarchies]]) for (const k of Object.keys(obj ?? {})) keys.add(`${kind}:${k}`);
  }
  const options = [['', 'Default (page / link name)'], ...TITLE_FIELDS.map((f) => [f, f]),
    ...[...keys].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((k) => { const i = k.indexOf(':'), n = nameOf(k.slice(0, i), k.slice(i + 1)); return [k, n ? `${k.slice(i + 1)} · ${n}` : k.slice(i + 1)]; })];
  const list = h('ul', { class: 'picker-list' });
  const choose = (v) => { closePopover(); saveSettings({ title_field: v || null }).then(rerenderView); };
  const draw = (q) => list.replaceChildren(...options.filter(([, l]) => l.toLowerCase().includes(q.toLowerCase())).slice(0, 80)
    .map(([v, l]) => h('li', {}, h('button', { type: 'button', class: 'link' + ((S.settings.title_field ?? '') === v ? ' current' : ''), onclick: () => choose(v) }, l))));
  const input = h('input', { type: 'search', placeholder: 'Search dimensions', 'aria-label': 'Search dimensions',
    oninput: (ev) => draw(ev.target.value), onkeydown: (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); list.querySelector('button')?.click(); } } });
  draw('');
  showPopover(anchor, [h('strong', {}, 'Show in row title'), input, list]);
  input.focus();
}
function listKeys(ev) {
  if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
  const rows = [...ev.currentTarget.querySelectorAll('.row-main')];
  const i = rows.indexOf(document.activeElement);
  if (i < 0) return;
  ev.preventDefault();
  rows[Math.max(0, Math.min(rows.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))].focus();
}
function searchHit(e, q) {
  q = q.toLowerCase();
  const vals = [e.page_name, e.link_name, e.page_url, ...e.events.map((x) => x.name), ...Object.values(e.evars).map(plain), ...Object.values(e.props).map(plain)];
  return vals.some((v) => v != null && String(v).toLowerCase().includes(q));
}

// Live
// Page host: from the hit's page URL, else from its tab's URL.
function pageHost(e) {
  for (const u of [e.page_url, tabOf(e).current_url, tabOf(e).initial_url]) {
    try { if (u) return new URL(u).host; } catch { /* not a URL */ }
  }
  return '';
}
// Options are rebuilt with every list render, so hosts of new hits appear.
function fillHostSelects() {
  for (const [id, all, key, vals] of [['page-host', 'All sites', 'pageHost', S.events.map(pageHost)], ['server-host', 'All servers', 'server', S.events.map((e) => e.tracking_server)]]) {
    const sel = $('#' + id);
    if (!sel) continue;
    const opts = [...new Set([...vals, S[key]].filter(Boolean))].sort();
    sel.replaceChildren(h('option', { value: '' }, all), ...opts.map((v) => h('option', { value: v, selected: v === S[key] }, v)));
  }
}
// Collapse presentation only; filters, pinned history and exports still use every matching hit.
function eventRuns(entries, { merge = false, single = false } = {}) {
  if (!S.collapseNonPage) return entries;
  const out = [];
  let run = null;
  for (const x of entries) {
    // Separators (gaps, SPA routes) do not split a run of clicks.
    if (run && (x.type === 'gap' || x.type === 'nav' || x.type === 'log')) { out.push(x); continue; }
    if (x.type !== 'event' || x.e.hit_type === 'page_view') {
      run = null;
      out.push(x);
      continue;
    }
    if (!run || (!merge && run.tab !== x.tab)) {
      run = { type: 'nonpage', key: `${S.viewedId}:${x.e.event_id}`, tab: x.tab, items: [] };
      out.push(run);
    }
    run.items.push(x);
  }
  // A run of one hit is shown as the hit itself, except in the row layout where clicks sit under their page view.
  return single ? out : out.map((x) => x.type === 'nonpage' && x.items.length === 1 ? x.items[0] : x);
}
const runOpen = (run) => S.openRuns?.has(run.key) ?? false;
function runToggle(run, compact = false) {
  return h('button', { type: 'button', class: 'run-toggle', 'data-run': run.key, 'aria-expanded': String(runOpen(run)), title: `${run.items.length} non-page-view event${run.items.length === 1 ? '' : 's'}`, onclick: () => {
    S.openRuns ??= new Set();
    if (runOpen(run)) S.openRuns.delete(run.key); else S.openRuns.add(run.key);
    S.autoScroll = false;
    renderLiveList();
    $(`[data-run="${CSS.escape(run.key)}"]`)?.focus();
  } }, compact ? [runOpen(run) ? '▾ ' : '▸ ', hitIcon(run.items[0].e), ` ${run.items.length}`] : `${runOpen(run) ? '▾' : '▸'} ${run.items.length} non-page-view event${run.items.length === 1 ? '' : 's'}`);
}
// Compare matrix: variables as rows, hits as columns. The baseline hit (flag) marks what differs from there on, in later hits only.
const MX_KINDS = [['ev', 'Events'], ['evar', 'eVars'], ['prop', 'Props'], ['list', 'List variables'], ['hier', 'Hierarchies']];
const namesOf = (e, kind) => (kind === 'ev' ? e.events.map((x) => x.name) : Object.keys({ evar: e.evars, prop: e.props, list: e.list_vars, hier: e.hierarchies }[kind] ?? {}));
// A page span starts at each page view and covers the clicks after it (the first span may start with clicks).
const pageTitleBtn = (e) => {
  const t = titleOf(e);
  return h('button', { type: 'button', class: 'title-btn page-title' + (t.muted ? ' muted' : ''), title: `${t.text}\n\nClick to choose the dimension shown here`, 'aria-haspopup': 'dialog', onclick: (ev) => openTitlePicker(ev.currentTarget) },
    t.label ? h('span', { class: 'title-label' }, t.label) : null, t.text);
};
// Persisted per recording, so a fresh panel (e.g. the side panel of a newly opened tab) keeps the comparison.
function setBaseline(id) {
  S.baseline = id;
  lsSet('aajr.baseline', id ? JSON.stringify({ s: S.viewedId, id }) : null);
}
// One width for all hit columns, set by dragging the right edge of any column; persisted. Matrix: any cell edge; column layout: handles over the column edges.
const clampW = (w) => Math.min(800, Math.max(80, Math.round(w)));
let mxColW = clampW(Number(lsGet('aajr.mxcol')) || 150);
let hColW = clampW(Number(lsGet('aajr.hcolw')) || 300);
function dragWidth(ev, startW, apply, done) {
  ev.preventDefault();
  const startX = ev.clientX;
  const move = (m) => apply(clampW(startW + m.clientX - startX));
  const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); done(); };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
}
const EDGE = 6;
function mxEdge(ev) {
  const cell = ev.target.closest?.('.matrix td:not(.mx-run), .matrix th.mx-col:not(.mx-run)');
  return cell && cell.getBoundingClientRect().right - ev.clientX <= EDGE ? cell : null;
}
function attachMxResize(list, table) {
  list.onpointermove = (ev) => { list.classList.toggle('mx-resizing', !!mxEdge(ev)); };
  list.onpointerdown = (ev) => {
    if (!mxEdge(ev)) return;
    dragWidth(ev, mxColW, (w) => { mxColW = w; table.style.setProperty('--mx-col-w', `${w}px`); }, () => lsSet('aajr.mxcol', String(mxColW)));
  };
}
// Column layout handles sit over the column edges, outside the scrolling columns (their scrollbars would eat a border zone).
function placeHandles() {
  const wrap = $('#live-list .hcols');
  if (!wrap) return;
  wrap.querySelectorAll('.hcol-resize').forEach((x) => x.remove());
  const base = wrap.getBoundingClientRect().left;
  for (const c of wrap.querySelectorAll('.hcol')) {
    const handle = h('span', { class: 'hcol-resize', title: 'Drag to resize all columns', role: 'separator', 'aria-orientation': 'vertical' });
    handle.style.left = `${c.getBoundingClientRect().right - base - EDGE / 2}px`;
    handle.addEventListener('pointerdown', (ev) => dragWidth(ev, hColW, (w) => { hColW = w; $('#live-list').style.setProperty('--hcol-w', `${w}px`); alignColumns($('#live-list')); placeHandles(); }, () => lsSet('aajr.hcolw', String(hColW))));
    wrap.append(handle);
  }
}
function matrixView(items) {
  const evs = items.map(({ e }) => e);
  const indices = new Map(evs.map((e, i) => [e.event_id, i]));
  const columns = eventRuns(liveEntries(items).filter((x) => x.type === 'event'), { merge: true }).filter((x) => x.type === 'event' || x.type === 'nonpage')
    .flatMap((x) => x.type === 'nonpage' ? [{ run: x, e: x.items[0].e }, ...(runOpen(x) ? x.items : [])] : [x]);
  const bi = evs.findIndex((e) => e.event_id === S.baseline);
  const base = bi < 0 ? null : evs[bi];
  const actual = S.cmpMode === 'actual';
  let changed = 0;
  const rows = MX_KINDS.flatMap(([kind, label]) => [...new Set(evs.flatMap((e) => namesOf(e, kind)))]
    .filter((n) => !isHidden(kind, n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((name) => {
      const cells = evs.map((e) => { const v = valueOf(e, kind, name); return v === undefined ? undefined : String(v); });
      const bv = base ? cells[bi] : undefined;
      // "Actual" ignores hits that do not set the variable at all.
      const diff = cells.map((v, i) => !!base && i > bi && v !== bv && !(actual && v === undefined));
      const row = { kind, label, name, cells, diff, changed: diff.some(Boolean), click: cells.some((v, i) => v !== undefined && evs[i].hit_type !== 'page_view') };
      if (row.changed) changed += 1;
      return row;
    }));
  const shown = base && S.cmpMode !== 'all' ? rows.filter((r) => r.changed) : rows;
  // Optional split: variables that only page views set (clicks never carry them) first, then the ones clicks set.
  const sections = S.splitLevels ? [['Page view level', shown.filter((r) => !r.click)], ['Click level', shown.filter((r) => r.click)]] : [[null, shown]];
  S.mxState = { base: !!base, changed };
  refreshMxOptions();
  const spans = [];
  columns.forEach(({ e, run }, i) => { if (!spans.length || (!run && e.hit_type === 'page_view')) spans.push({ i, n: 1 }); else spans[spans.length - 1].n += 1; });
  const pvAt = (i) => i > 0 && !columns[i].run && columns[i].e.hit_type === 'page_view';
  const corner = h('th', { class: 'mx-corner', rowspan: 2 });
  const pageRow = h('tr', { class: 'mx-pages' }, corner,
    spans.map((sp) => h('th', { class: 'mx-page' + (pvAt(sp.i) ? ' pv' : ''), colspan: sp.n }, h('span', { class: 'mx-stick' }, pageTitleBtn(columns[sp.i].e)))));
  const head = h('tr', {},
    columns.map(({ e, run }, ci) => {
      if (run) return h('th', { class: 'mx-col mx-run' }, runToggle(run, true));
      const i = indices.get(e.event_id);
      const title = titleOf(e);
      return h('th', { class: 'mx-col' + (i === bi ? ' base' : i < bi ? ' before' : '') + (pvAt(ci) ? ' pv' : '') + (e.hit_type === 'page_view' ? ' isp' : '') },
        h('div', { class: 'mx-h' }, hitIcon(e), h('span', { class: 'mono mx-time' }, fmtShort(e.timestamp)),
          h('button', { type: 'button', class: 'base-btn', 'aria-pressed': String(i === bi), 'aria-label': i === bi ? 'Remove baseline' : 'Use this hit as baseline', title: i === bi ? 'Remove baseline' : 'Use this hit as baseline: show what changes from here on',
            onclick: () => { setBaseline(i === bi ? null : e.event_id); renderLiveList(); } }, icon('flag', { size: 12 }))),
        title.label !== 'page_url' ? h('div', { class: 'mx-title', title: title.text }, title.text) : null);
    }));
  S.mxCollapsed ??= new Set();
  const fold = (key, cls, text) => {
    const closed = S.mxCollapsed.has(key);
    return h('tr', { class: cls }, h('th', { colspan: columns.length + 1 }, h('button', { type: 'button', class: 'mx-fold mx-stick', 'aria-expanded': String(!closed), onclick: () => {
      if (closed) S.mxCollapsed.delete(key); else S.mxCollapsed.add(key);
      renderLiveList();
    } }, `${closed ? '▸' : '▾'} ${text}`)));
  };
  const body = sections.flatMap(([title, list]) => {
    if (!list.length) return [];
    const secKey = `sec:${title}`;
    return [
      title ? fold(secKey, 'mx-sec', `${title} (${list.length})`) : null,
      ...(title && S.mxCollapsed.has(secKey) ? [] : MX_KINDS.flatMap(([kind, label]) => {
        const group = list.filter((r) => r.kind === kind);
        if (!group.length) return [];
        const grpKey = `grp:${title}:${kind}`;
        return [fold(grpKey, 'mx-grp', `${label} (${group.length})`),
          ...(S.mxCollapsed.has(grpKey) ? [] : group).map((r) => {
            const fav = (S.settings.favorites ?? []).includes(pinKey(r.kind, r.name));
            return h('tr', { class: [r.changed && 'changed', fav && 'favorite'].filter(Boolean).join(' ') },
              h('th', { class: 'mx-label' }, varChip(r.kind, r.name), nameTag(r.kind, r.name), fav ? h('span', { class: 'mx-star', title: 'Favorite', 'aria-label': 'Favorite' }, icon('star', { filled: true, size: 12 })) : null),
              columns.map(({ e, run }, ci) => {
                if (run) return h('td', { class: 'mx-run', 'aria-label': `${run.items.length} grouped non-page-view events` }, '…');
                const i = indices.get(e.event_id), v = r.cells[i];
                const td = h('td', { class: [r.kind === 'ev' && 'ctr', r.diff[i] && 'diff', i === bi && 'base', v === undefined && 'none', pvAt(ci) && 'pv', e.hit_type === 'page_view' && 'isp'].filter(Boolean).join(' ') }, v === undefined ? '' : v);
                td.addEventListener('mouseenter', () => { clearTimeout(tipT); tipT = setTimeout(() => showCellTip(td, evs, r.cells, bi, i), 120); });
                td.addEventListener('mouseleave', hidePillTip);
                return td;
              }));
          })];
      })),
    ].filter(Boolean);
  });
  const cols = h('colgroup', {}, h('col', { class: 'mx-labelw' }), columns.map(({ run }) => h('col', { class: run ? 'mx-runw' : 'mx-colw' })));
  const table = h('table', { class: 'matrix' }, cols, h('thead', {}, pageRow, head), h('tbody', {}, body));
  table.style.setProperty('--mx-col-w', `${mxColW}px`);
  table.style.setProperty('--mx-runs', String(columns.filter((c) => c.run).length));
  table.style.setProperty('--mx-cols', String(columns.filter((c) => !c.run).length));
  return h('div', { class: 'mx-wrap' }, table);
}
// Column layout: one column per hit, header + the same expandable groups as the row detail.
function hitColumn(e, opts) {
  const tab = tabOf(e);
  const t = titleOf(e);
  const n = (o) => Object.keys(o ?? {}).length;
  const pill = (kind, count, label, group) => (count ? groupPill(chip(kind, String(count), `${count} ${label}`), group, e, kind) : null);
  return h('section', { class: `hcol src-${e.source} ct-${callType(e)}` + (opts.match ? ' match' : '') + (e.hit_type === 'page_view' ? ' isp' : ''), 'data-id': e.event_id },
    (S.shots ?? []).length ? h('div', { class: 'hcol-shot' }, shotCell(e)) : null,
    h('header', { class: 'hcol-h' },
      h('div', { class: 'meta' },
        hitIcon(e), h('span', { class: 'mono' }, fmtShort(e.timestamp)), S.journeyGroup === 'tab' ? null : h('span', { class: 'badge', title: tab.title }, tab.badge),
        e.parse_status !== 'complete' ? h('span', { class: 'pstat ' + e.parse_status, title: e.parse_status }, icon(e.parse_status === 'partial' ? 'warn' : 'fail')) : null,
        opts.delta != null ? h('span', { class: 'delta' }, fmtDur(opts.delta)) : null),
      h('button', { type: 'button', class: 'title-btn hcol-title' + (t.muted ? ' muted' : ''), title: `${t.text}\n\nClick to choose the dimension shown here`, 'aria-haspopup': 'dialog', onclick: (ev) => openTitlePicker(ev.currentTarget) },
        t.label ? h('span', { class: 'title-label' }, t.label) : null, t.text),
      h('span', { class: 'chips', onclick: (ev) => { const g = ev.target.closest('[data-group]')?.dataset.group; if (g) openHitGroup(e.event_id, g); } },
        pill('ev', e.events.length, 'events', 'events'), pill('evar', n(e.evars), 'eVars', 'variables'), pill('prop', n(e.props), 'props', 'variables'),
        pill('list', n(e.list_vars), 'list variables', 'variables'), pill('hier', n(e.hierarchies), 'hierarchies', 'variables'),
        e.products.length ? groupPill(chip('prod', [icon('cart', { size: 11 }), ` ${e.products.length}`], `${e.products.length} products`), 'products', e, 'prod') : null),
      (S.settings.favorites ?? []).length ? h('div', { class: 'hcol-favs' }, favChips(e, true), favChips(e, false)) : null),
    hitDetail(e));
}
function horizontalList(entries, highlight) {
  let prev = null;
  // One block per page: a title bar over the page view and the clicks after it, then their columns.
  const pages = [];
  let cur = null;
  if (S.journeyGroup === 'tab') {
    // Hits of the same tab sit together, each tab introduced by a separator; gaps and journey marks stay with the tab before them.
    const order = [];
    const by = new Map();
    let last = null;
    for (const x of entries) {
      const id = x.tab ?? last;
      last = id;
      if (!by.has(id)) { by.set(id, []); order.push(id); }
      by.get(id).push(x);
    }
    entries = order.flatMap((id) => { const t = S.tabs.get(id) ?? NO_TAB; return [{ type: 'tabhead', label: `${t.badge} · ${t.title}` }, ...by.get(id)]; });
  }
  for (const x of eventRuns(entries, { merge: true })) {
    if (x.type === 'tabhead') { pages.push({ first: null, pv: false, kids: [h('div', { class: 'hsep tabhead' + (S.tabLabels ? '' : ' bare'), title: x.label, role: 'separator', 'aria-label': x.label }, S.tabLabels ? x.label : null)] }); cur = null; continue; }
    const isHit = x.type === 'event';
    if ((isHit || x.type === 'nonpage') && (!cur || (isHit && x.e.hit_type === 'page_view'))) { cur = { first: isHit ? x.e : x.items[0].e, pv: pages.length > 0 && isHit && x.e.hit_type === 'page_view', kids: [] }; pages.push(cur); }
    if (!cur) { cur = { first: null, pv: false, kids: [] }; pages.push(cur); }
    let node;
    if (x.type === 'nonpage') {
      const hits = x.items.map((item) => {
        const d = S.showDelta && prev != null ? item.ts - prev : null;
        prev = item.ts;
        return runOpen(x) ? hitColumn(item.e, { delta: d, match: highlight && item.match }) : null;
      });
      node = h('div', { class: 'run-columns' }, runToggle(x, true), hits);
    } else if (x.type === 'gap') node = h('div', { class: 'hsep gap' }, gapRow(x.g).textContent);
    else if (x.type === 'log') node = h('div', { class: 'hsep log', title: x.items.map(logLine).join('\n') }, `Launch log ×${x.items.length}`);
    else if (x.type === 'nav') node = !S.navRows ? null : h('div', { class: 'hsep' }, navRow(x.n, S.journeyGroup === 'tab', x.count).textContent);
    else if (x.type === 'mark') node = h('div', { class: 'hsep' }, `${x.m.j.name} ${x.m.edge === 'start' ? 'started' : 'ended'} · ${fmtShort(x.m.edge === 'start' ? x.m.j.from : x.m.j.to)}`);
    else {
      const d = S.showDelta && prev != null ? x.ts - prev : null;
      prev = x.ts;
      node = hitColumn(x.e, { delta: d, match: highlight && x.match });
    }
    if (node) cur.kids.push(node);
  }
  return h('div', { class: 'hcols' }, pages.map((pg) => h('div', { class: 'hpage' + (pg.pv ? ' pv' : '') },
    h('div', { class: 'hpage-h' }, h('span', { class: 'mx-stick' }, pg.first ? pageTitleBtn(pg.first) : null)),
    h('div', { class: 'hpage-cols' }, pg.kids))));
}
// Deletes the viewed session's hits for good; an active recording keeps running.
async function clearHits() {
  if (!S.session || !S.events.length) return;
  if (!(await confirmDialog(`Delete all ${S.events.length} hits of "${S.session.name}" from this browser? This cannot be undone.`, 'Delete'))) return;
  try {
    await send({ cmd: 'clear', session_id: S.session.session_id });
    toast('Hits deleted.');
    await refresh();
  } catch (e) {
    toast(e.message === 'Unknown command clear'
      ? 'Could not delete: reload the extension in your browser extensions page, then reopen this panel and try again.'
      : `Could not delete: ${e.message}`);
  }
}
function liveItems() {
  const p = profile();
  return S.events
    .map((e) => ({ e, match: p ? matchesProfile(e, p, tabOf) : false }))
    .filter(({ e, match }) => (!S.warningsOnly || e.parse_status !== 'complete') && (!S.pageHost || pageHost(e) === S.pageHost) && (!S.server || e.tracking_server === S.server) && (!S.callType || callType(e) === S.callType) && inJourneyFocus(e) && (!S.search || searchHit(e, S.search)) && (!p || !S.onlyMatching || match));
}
function clearFilters() {
  Object.assign(S, { search: '', warningsOnly: false, pageHost: '', server: '', callType: '', journeyFocus: '' });
  saveSettings({ active_filter_profile_id: null });
  renderAll();
}
function renderLive() {
  const views = $('#views');
  views.classList.remove('h');
  $('#panel').classList.remove('aside');
  S.shown = null;
  if (!S.session) {
    views.replaceChildren(empty('Not recording.', 'Press Start recording, then browse as usual. Closing this panel does not stop recording.'));
    return;
  }
  if (!S.events.length) {
    const rec = isActiveView() && S.rec.status === 'recording';
    views.replaceChildren(empty(rec ? 'Waiting for hits…' : 'Empty recording', rec
      ? 'Recording. No analytics requests detected yet. Load a page that uses Adobe Analytics or Google Analytics, or add a custom tracking pattern in Settings.'
      : 'This recording has no hits.'));
    return;
  }
  const sel = h('select', { 'aria-label': 'Filter profile', onchange: (e) => {
    saveSettings({ active_filter_profile_id: e.target.value || null });
    S.onlyMatching = profile()?.show_matching_only ?? true;
    renderLive();
  } }, h('option', { value: '' }, 'No filter'), S.profiles.map((p) => h('option', { value: p.profile_id, selected: p.profile_id === S.settings.active_filter_profile_id }, p.name)));
  const only = h('label', {}, h('input', { type: 'checkbox', checked: S.onlyMatching, disabled: !profile(), onchange: (e) => { S.onlyMatching = e.target.checked; renderLiveList(); } }), ' only matching');
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search events, page, values', 'aria-label': 'Search', value: S.search, oninput: (e) => { S.search = e.target.value; renderLiveList(); } });
  const hostSel = (id, label, key) => h('select', { id, 'aria-label': label, onchange: (e) => { S[key] = e.target.value; renderLiveList(); } });
  const pageSel = hostSel('page-host', 'Page host', 'pageHost');
  const serverSel = hostSel('server-host', 'Tracking server', 'server');
  const journeys = S.session?.journeys ?? [];
  const journeySel = journeys.length ? h('select', { 'aria-label': 'Journey focus', onchange: (e) => { S.journeyFocus = e.target.value; renderLiveList(); } },
    h('option', { value: '' }, 'All hits'), h('option', { value: 'any', selected: S.journeyFocus === 'any' }, 'Only journeys'),
    journeys.map((j) => h('option', { value: j.journey_id, selected: S.journeyFocus === j.journey_id }, j.name))) : null;
  const typeSel = h('select', { 'aria-label': 'Call type', onchange: (e) => { S.callType = e.target.value; renderLiveList(); } },
    h('option', { value: '' }, 'All call types'), Object.entries(CALL_TYPES).map(([v, [label]]) => h('option', { value: v, selected: v === S.callType }, label)));
  const seg = h('select', { 'aria-label': 'Group by', onchange: (e) => { S.journeyGroup = e.target.value; renderLiveList(); } },
    (S.horizontal ? [['merged', 'No grouping'], ['tab', 'Group by tab']] : [['merged', 'No grouping'], ['journey', 'Group by journey'], ['tab', 'Group by tab'], ['page', 'Group by page']]).map(([v, l]) => h('option', { value: v, selected: S.journeyGroup === v }, l)));
  // Profile select only when profiles exist (T-008); they are managed in Settings.
  const hasProfiles = S.profiles.length > 0;
  views.replaceChildren(h('div', { class: 'toolbar' },
    sect('filters', 'Filters', h('div', { class: 'filters' }, hasProfiles ? sel : null, hasProfiles ? only : null, pageSel, serverSel, typeSel, journeySel, seg, search)),
    sect('pinned', 'Pinned', h('div', { class: 'pinned', id: 'pinned' }))), h('div', { id: 'live-list', onkeydown: listKeys }));
  views.classList.toggle('h', S.horizontal);
  // DevTools tab: header and filters stack in a fixed column on the left, the hit columns scroll to its right.
  $('#panel').classList.toggle('aside', S.horizontal && LAYOUT_CTX === 'horizontal');
  // Screenshots load late; their height decides where every column header starts.
  $('#live-list').addEventListener('load', () => { alignColumns($('#live-list')); placeHandles(); }, true);
  // Cmd (or Ctrl) + wheel scrolls all hit columns together.
  $('#live-list').addEventListener('wheel', (ev) => {
    if (!S.horizontal || S.matrix || !(ev.metaKey || ev.ctrlKey)) return;
    ev.preventDefault();
    for (const c of $('#live-list').querySelectorAll('.hcol')) c.scrollTop += ev.deltaY;
  }, { passive: false });
  $('#live-list').addEventListener('scroll', () => {
    if (!S.horizontal) return;
    const l = $('#live-list');
    S.autoScroll = l.scrollLeft + l.clientWidth >= l.scrollWidth - 24;
  });
  renderLiveList();
}
// Same height for the favorites block of every column, so the detail groups below start on one line.
function alignColumns(list) {
  // Open groups of one kind get the height of the tallest, so the groups below start on one line in every column.
  const groups = [...list.querySelectorAll('details.grp[data-group]')];
  for (const g of groups) g.style.minHeight = '';
  const by = new Map();
  for (const g of groups.filter((x) => x.open)) by.set(g.dataset.group, [...(by.get(g.dataset.group) ?? []), g]);
  for (const els of by.values()) {
    const max = Math.max(...els.map((el) => el.offsetHeight));
    for (const el of els) el.style.minHeight = `${max}px`;
  }
  for (const sel of ['.hcol-favs', '.hcol-shot']) {
    const els = [...list.querySelectorAll(sel)];
    for (const el of els) el.style.minHeight = '';
    const max = Math.max(0, ...els.map((el) => el.offsetHeight));
    for (const el of els) el.style.minHeight = `${max}px`;
  }
}
function renderLiveList() {
  const list = $('#live-list');
  if (!list) return;
  hidePillTip();
  saveViewState();
  fillHostSelects();
  const items = liveItems(), p = profile();
  renderPinned(items.map(({ e }) => e));
  const filtered = isFiltered();
  const clear = $('#clear-filters');
  if (clear) clear.disabled = !filtered;
  S.shown = { n: items.length, filtered };
  renderFooter();
  if (!items.length) {
    list.replaceChildren(h('div', {}, empty('No events match.', '')));
    return;
  }
  list.classList.toggle('mx', S.horizontal && S.matrix);
  if (S.horizontal && S.matrix) {
    const view = matrixView(items);
    list.replaceChildren(view);
    attachMxResize(list, view.firstChild);
    if (S.autoScroll) list.scrollLeft = list.scrollWidth;
    return;
  }
  if (S.horizontal) {
    // Keep each column's own scroll position across re-renders.
    const tops = new Map([...list.querySelectorAll('.hcol')].map((c) => [c.dataset.id, c.scrollTop]));
    list.onpointermove = list.onpointerdown = null;
    list.classList.remove('mx-resizing');
    list.style.setProperty('--hcol-w', `${hColW}px`);
    list.replaceChildren(horizontalList(liveEntries(items), p && !S.onlyMatching));
    alignColumns(list);
    placeHandles();
    for (const c of list.querySelectorAll('.hcol')) c.scrollTop = tops.get(c.dataset.id) ?? 0;
    if (S.autoScroll) list.scrollLeft = list.scrollWidth;
    return;
  }
  list.replaceChildren(...groupedLists(liveEntries(items), p && !S.onlyMatching),
    h('div', {}, h('button', { type: 'button', class: 'jump', id: 'jump', hidden: S.autoScroll, onclick: () => { S.autoScroll = true; scrollBottom(); } }, '↓ Jump to latest')));
  if (S.autoScroll) scrollBottom();
}
const scrollBottom = () => { const v = $('#views'); v.scrollTop = v.scrollHeight; };
$('#views').addEventListener('scroll', () => {
  if (S.view !== 'live' || S.settingsOpen) return;
  const v = $('#views');
  S.autoScroll = v.scrollTop + v.clientHeight >= v.scrollHeight - 24;
  $('#jump')?.toggleAttribute('hidden', S.autoScroll);
});

// Rename a journey in the popover (T-014).
function renameJourney(anchor, session_id, j) {
  const input = h('input', { value: j.name, 'aria-label': 'Journey name', maxlength: '120' });
  const save = async () => {
    closePopover();
    await command({ cmd: 'rename-journey', session_id, journey_id: j.journey_id, name: input.value }, 'Journey renamed.');
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } });
  showPopover(anchor, [h('strong', {}, 'Rename journey'), input,
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'primary', onclick: save }, 'Save'), h('button', { type: 'button', onclick: closePopover }, 'Cancel'))]);
  input.select();
}
// Journeys (T-012): user-set breakpoints; an open journey runs until now.
const journeyOf = (ts) => (S.session?.journeys ?? []).find((j) => ts >= j.from && (j.to == null || ts <= j.to)) ?? null;
function inJourneyFocus(e) {
  if (!S.journeyFocus) return true;
  // A restored focus may name a journey of another session: ignore it then.
  if (S.journeyFocus !== 'any' && !(S.session?.journeys ?? []).some((x) => x.journey_id === S.journeyFocus)) return true;
  const j = journeyOf(e.timestamp);
  return S.journeyFocus === 'any' ? !!j : j?.journey_id === S.journeyFocus;
}
// Grouping (merged / by tab / by page) with navigation separators and coverage gaps, limited to the shown hits' time span.
// Launch debug messages: each belongs to the nearest hit of its tab within the window; the rest become "Launch log" items.
const launchOn = () => !!S.settings.launch_debug && (S.logs ?? []).length > 0;
function launchSplit() {
  const key = `${S.logs?.length}:${S.events.length}:${S.settings.launch_window_ms}:${S.viewedId}`;
  if (launchSplit.key === key) return launchSplit.val;
  const win = S.settings.launch_window_ms ?? 1000;
  const byTab = new Map();
  for (const e of S.events) { if (!byTab.has(e.tab_id)) byTab.set(e.tab_id, []); byTab.get(e.tab_id).push(e); }
  const byHit = new Map(), orphans = [];
  for (const m of S.logs ?? []) {
    if (m.kind === 'container') continue;
    let best = null;
    for (const e of byTab.get(m.tab_id) ?? []) if (Math.abs(e.timestamp - m.timestamp) <= win && (!best || Math.abs(e.timestamp - m.timestamp) < Math.abs(best.timestamp - m.timestamp))) best = e;
    if (best) { if (!byHit.has(best.event_id)) byHit.set(best.event_id, []); byHit.get(best.event_id).push(m); } else orphans.push(m);
  }
  // Consecutive orphans of one tab, close in time, form one item.
  const items = [];
  for (const m of orphans) {
    const last = items.at(-1);
    if (last && last.tab === m.tab_id && m.timestamp - last.items.at(-1).timestamp <= Math.max(win, 1000)) last.items.push(m);
    else items.push({ type: 'log', ts: m.timestamp, tab: m.tab_id, items: [m] });
  }
  launchSplit.key = key;
  launchSplit.val = { byHit, items };
  return launchSplit.val;
}
// Rules named in a hit's debug messages, joined with the container read from its tab (code: readable library block, else runtime code).
function launchRules(msgs, tab) {
  const names = [...new Set(msgs.map((m) => /\bRule\s+["“'‘]([^"”'’]+)["”'’]/i.exec(m.text)?.[1]).filter(Boolean))];
  const boxes = (S.logs ?? []).filter((l) => l.kind === 'container');
  const box = boxes.findLast((l) => l.tab_id === tab) ?? boxes.at(-1);
  return names.map((name) => ({ name, rule: box?.rules.find((r) => r.name === name) }));
}
// Find which rules set a given variable (eVar12, prop5, etc).
function rulesSettingVar(varName, tab) {
  const boxes = (S.logs ?? []).filter((l) => l.kind === 'container');
  const box = boxes.findLast((l) => l.tab_id === tab) ?? boxes.at(-1);
  if (!box?.rules) return [];
  const pattern = new RegExp(`\\b(?:_satellite\\.setVar\\s*\\(\\s*['"${varName}['"]|setVar\\s*\\(['"${varName}['"]|\\b${varName}\\s*[:=]|_satellite\\.eVar\\[['"]${varName}['"]|\\b(?:s|t|_satellite\\.eVar|\\.${varName}))`, 'i');
  return box.rules.filter((r) => {
    const src = r.block || r.code;
    return src && pattern.test(src);
  });
}
const VARS = /\b(eVar\d+|prop\d+|event\d+|list\d+|hier\d+|pageName|channel|campaign|purchaseID|server|state|zip|products|events|pageType)\b/g;
// Modal für Variable-Details mit Rules, die sie setzen
let varDetailModal = null;
function showVarDetails(varName, tab) {
  const rules = rulesSettingVar(varName, tab);
  if (!rules.length) {
    alert(`No Launch rules found that set ${varName}`);
    return;
  }
  const content = h('div', { class: 'var-detail-modal' },
    h('div', { class: 'modal-header' }, h('h3', {}, `Tracking ${varName}`), h('button', { type: 'button', onclick: () => varDetailModal?.remove() }, '✕')),
    h('div', { class: 'modal-body' },
      h('p', { class: 'muted' }, `Found in ${rules.length} rule${rules.length !== 1 ? 's' : ''} that set this variable:`),
      rules.map((rule) => h('details', { class: 'var-rule', open: true }, [
        h('summary', {}, rule.name),
        h('dl', { class: 'kv' },
          [['Events', rule.events?.join(', ') || '–'], ['Conditions', rule.conditions?.join(', ') || '–']].map((row) => [h('dt', {}, row[0]), h('dd', {}, row[1])])),
        rule.block || rule.code ? h('pre', { class: 'launch-log' }, rule.block || rule.code) : h('p', { class: 'muted' }, 'No code found.'),
      ]))));
  varDetailModal = h('div', { class: 'modal-overlay', onclick: (e) => e.target === varDetailModal && varDetailModal.remove() }, content);
  document.body.append(varDetailModal);
}
const launchOrphans = () => (launchOn() ? launchSplit().items : []);
function liveEntries(items) {
  if (!items.length) return [];
  const lo = items[0].e.timestamp, hi = items.at(-1).e.timestamp;
  const tabs = new Set(items.map(({ e }) => e.tab_id));
  const s = S.session;
  const inRange = (ts) => ts >= lo && ts <= hi;
  return collapseNavs([
    ...items.map(({ e, match }) => ({ type: 'event', ts: e.timestamp, tab: e.tab_id, e, match })),
    ...S.navs.filter((n) => tabs.has(n.tab_id) && inRange(n.started_at)).map((n) => ({ type: 'nav', ts: n.started_at, tab: n.tab_id, n })),
    ...launchOrphans().filter((o) => tabs.has(o.tab) && inRange(o.ts)),
    ...(s?.pauses ?? []).filter((p) => inRange(p.from)).map((p) => ({ type: 'gap', ts: p.from, g: { kind: 'pause', ts: p.from, to: p.to } })),
    ...(s?.journeys ?? []).flatMap((j) => [
      inRange(j.from) ? { type: 'mark', ts: j.from, m: { j, edge: 'start' } } : null,
      j.to != null && inRange(j.to) ? { type: 'mark', ts: j.to, m: { j, edge: 'end' } } : null,
    ]).filter(Boolean),
  ].sort((a, b) => a.ts - b.ts));
}
// Navigations of a tab with no hit in between collapse into the last one (the page the next hits belong to); x.count = how often that URL occurred in the run.
function collapseNavs(entries) {
  const runs = new Map();
  const out = [];
  for (const x of entries) {
    if (x.type === 'event') runs.delete(x.tab);
    if (x.type === 'nav') {
      const r = runs.get(x.tab);
      const urls = r?.urls ?? new Map();
      urls.set(x.n.url, (urls.get(x.n.url) ?? 0) + 1);
      x.count = urls.get(x.n.url);
      if (r) out[r.at] = null;
      runs.set(x.tab, { at: out.length, urls });
    }
    out.push(x);
  }
  return out.filter(Boolean);
}
const logLine = (m) => `${fmtShort(m.timestamp)} ${m.level === 'log' ? '' : `${m.level} `}${m.text}`;
function logItem(m, search, levelFilter) {
  if (search && !m.text.toLowerCase().includes(search.toLowerCase())) return null;
  if (levelFilter && m.level !== levelFilter) return null;
  let text = m.text, json = null;
  try { json = JSON.parse(m.text); text = null; } catch { /* not json */ }
  const icon = m.level === 'log' ? '○' : m.level === 'debug' ? '→' : m.level === 'info' ? 'ⓘ' : m.level === 'warn' ? '⚠' : '✕';
  return h('div', { class: 'log-item log-' + m.level },
    h('span', { class: 'log-time' }, fmtShort(m.timestamp)),
    h('span', { class: 'log-level', title: m.level }, icon),
    h('div', { class: 'log-content' }, json ? h('code', {}, JSON.stringify(json, null, 2)) : h('span', {}, text)));
}
function logRow(x) {
  let searchQ = '', levelF = '';
  const container = h('div', { class: 'log-items' }, x.items.map((m) => logItem(m, '', '')));
  const refreshFilter = () => {
    container.replaceChildren(...x.items.filter((m) => logItem(m, searchQ, levelF)).map((m) => logItem(m, searchQ, levelF)));
  };
  const input = h('input', { type: 'text', placeholder: 'Search logs...', onkeyup: (e) => {
    searchQ = e.target.value.toLowerCase();
    refreshFilter();
  } });
  const levels = ['log', 'debug', 'info', 'warn', 'error'];
  const levelCounts = Object.fromEntries(levels.map((lvl) => [lvl, x.items.filter((m) => m.level === lvl).length]));
  const levelButtons = levels.map((lvl) => {
    const btn = h('button', { type: 'button', class: 'log-level-btn', title: lvl, onclick: () => {
      levelF = levelF === lvl ? '' : lvl;
      btn.classList.toggle('active', levelF === lvl);
      refreshFilter();
    } }, lvl === 'log' ? '○' : lvl === 'debug' ? '→' : lvl === 'info' ? 'ⓘ' : lvl === 'warn' ? '⚠' : '✕', ` ${levelCounts[lvl]}`);
    return btn;
  });
  const d = h('details', { class: 'logitem' }, h('summary', { class: 'logitem-sum' }, `Launch log · ${x.items.length} message${x.items.length === 1 ? '' : 's'} · ${fmtShort(x.ts)}`),
    h('div', { class: 'log-search' }, h('div', { class: 'log-search-input' }, input), h('div', { class: 'log-level-filter' }, levelButtons)),
    container);
  return h('li', { class: 'logrow' }, d);
}
function gapRow(g) {
  return h('li', { class: 'gap' }, `❚❚ Paused ${fmtShort(g.ts)}–${g.to ? fmtShort(g.to) : 'now'}${g.to ? ` (${fmtDur(g.to - g.ts).slice(1)})` : ''}. Nothing recorded.`);
}
const navKind = { document: '⤓ page load', history: '↪ SPA route', fragment: '# fragment' };
const navText = (n, inTab) => `${inTab ? '' : `${(S.tabs.get(n.tab_id) ?? NO_TAB).badge} · `}${navKind[n.kind]} · ${hostPath(n.url)}`;
function navRow(n, inTab, count) {
  return h('li', { class: 'sep' }, h('span', {}, navText(n, inTab)), count > 1 ? h('span', { class: 'muted', title: `${count} navigations to this URL in a row` }, `×${count}`) : null);
}
// A collapsible group section; collapsed state per group key survives re-renders.
function groupSection(key, title, ...lists) {
  S.collapsed ??= new Set();
  const d = h('details', { class: 'group', open: !S.collapsed.has(key) }, h('summary', { class: 'group-h group-sum' }, title), ...lists);
  d.addEventListener('toggle', () => { if (d.open) S.collapsed.delete(key); else S.collapsed.add(key); saveViewState(); updateStickyTop(); });
  return d;
}
function groupedLists(entries, highlight) {
  const listOf = (items, inTab, collapse = true, previous = null) => {
    let prev = previous;
    return h('ol', { class: 'list' }, (collapse ? eventRuns(items, { single: true }) : items).map((x) => {
      if (x.type === 'nonpage') {
        const children = runOpen(x) ? listOf(x.items, inTab, false, prev) : null;
        prev = x.items.at(-1).ts;
        return h('li', { class: 'nonpage-run' }, runToggle(x), children);
      }
      if (x.type === 'gap') return gapRow(x.g);
      if (x.type === 'log') return logRow(x);
      if (x.type === 'nav') return S.navRows ? navRow(x.n, inTab, x.count) : null;
      if (x.type === 'mark') {
        return h('li', { class: 'jmark' }, icon('flag', { size: 12 }), ` ${x.m.j.name} ${x.m.edge === 'start' ? 'started' : 'ended'} · ${fmtShort(x.m.edge === 'start' ? x.m.j.from : x.m.j.to)} `,
          h('button', { type: 'button', class: 'link', 'aria-label': `Rename ${x.m.j.name}`, title: 'Rename journey', onclick: (ev) => renameJourney(ev.currentTarget, S.viewedId, x.m.j) }, icon('edit', { size: 12 })));
      }
      const d = S.showDelta && prev != null ? x.ts - prev : null;
      prev = x.ts;
      // Clicks sit indented under the page view they happened on.
      return h('li', { class: x.e.hit_type.startsWith('link') ? 'child' : '' }, eventRow(x.e, { delta: d, match: highlight && x.match }));
    }));
  };
  if (S.journeyGroup === 'journey') {
    const out = [];
    let cur = null;
    for (const x of entries.filter((y) => y.type !== 'mark')) {
      const j = x.type === 'event' ? journeyOf(x.ts) : cur?.j ?? null;
      const key = j?.journey_id ?? 'none';
      if (!cur || cur.key !== key) { cur = { key, j, items: [] }; out.push(cur); }
      cur.items.push(x);
    }
    return out.filter((g) => g.items.some((x) => x.type === 'event')).map((g, i) => {
      const n = g.items.filter((x) => x.type === 'event').length;
      const title = g.j ? `${g.j.name} · ${fmtShort(g.j.from)}–${g.j.to ? fmtShort(g.j.to) : 'now'} (${n})` : `Outside journeys (${n})`;
      return groupSection(`journey:${g.key}:${i}`, title, listOf(g.items));
    });
  }
  if (S.journeyGroup === 'tab') {
    const out = [];
    for (const [id, t] of S.tabs) {
      const items = entries.filter((x) => x.tab === id || x.type === 'gap');
      const n = items.filter((x) => x.type === 'event').length;
      if (n) out.push(groupSection(`tab:${id}`, `${t.badge} · ${t.title} (${n})`, listOf(items, true)));
    }
    return out;
  }
  if (S.journeyGroup === 'page') {
    const groups = [], open = {}, out = [];
    for (const x of entries) {
      if (x.type === 'gap') { groups.push({ gap: x }); continue; }
      if (x.type === 'nav' || !open[x.tab]) {
        const g = { key: x.type === 'nav' ? `nav:${x.n.navigation_id}` : `first:${x.tab}`, head: x.type === 'nav' ? x.n : { tab_id: x.tab, kind: 'unknown', url: x.e.page_url ?? '' }, items: [] };
        groups.push(g);
        open[x.tab] = g;
        if (x.type === 'nav') continue;
      }
      open[x.tab].items.push(x);
    }
    for (const g of groups) {
      if (g.gap) { out.push(h('ol', { class: 'list' }, gapRow(g.gap.g))); continue; }
      if (!g.items.length) continue;
      const kind = { document: 'page load', history: 'SPA route', fragment: 'fragment', unknown: 'before first navigation' }[g.head.kind];
      out.push(groupSection(`page:${g.key}`, `${(S.tabs.get(g.head.tab_id) ?? NO_TAB).badge} · ${kind} · ${hostPath(g.head.url)} (${g.items.length})`, listOf(g.items)));
    }
    return out;
  }
  return [listOf(entries)];
}

// ---------- rule editor (filter profiles) ----------
function rulesEditor(rules, label) {
  const box = h('div', { class: 'rules' });
  const draw = () => box.replaceChildren(
    ...rules.map((r, i) => h('div', { class: 'editor-row', role: 'group', 'aria-label': `${label} rule ${i + 1}` },
      h('input', { list: 'rule-fields', 'aria-label': `${label} rule ${i + 1} field`, value: r.field, oninput: (e) => { r.field = e.target.value.trim(); } }),
      h('select', { 'aria-label': `${label} rule ${i + 1} operator`, onchange: (e) => { r.op = e.target.value; } }, OPS.map((o) => h('option', { selected: o === r.op }, o))),
      h('input', { 'aria-label': `${label} rule ${i + 1} value`, value: r.value ?? '', oninput: (e) => { r.value = e.target.value; } }),
      h('button', { type: 'button', onclick: () => { rules.splice(i, 1); draw(); } }, 'Remove rule'))),
    h('div', {}, h('button', { type: 'button', onclick: () => { rules.push({ field: 'event', op: 'equals', value: '' }); draw(); } }, `+ ${label} rule`)));
  draw();
  return box;
}

// Sessions
async function renderSessions() {
  const views = $('#views');
  if (!S.sessions.length) { views.replaceChildren(empty('No saved recordings.', 'Recordings are stored locally in this browser profile until you delete them.')); return; }
  const usage = h('p', { class: 'muted' }, 'Recordings are kept until you delete them.');
  navigator.storage?.estimate?.().then((est) => { usage.textContent = `Using ${(est.usage / 1048576).toFixed(1)} MB of browser storage. Recordings are kept until you delete them.`; }, () => {});
  const cards = S.sessions.map((s) => {
    const isViewed = s.session_id === S.viewedId, active = s.session_id === S.rec.active_session_id;
    const dur = (s.stopped_at ?? Date.now()) - s.started_at;
    const name = S.renaming === s.session_id
      ? h('form', { onsubmit: async (e) => {
        e.preventDefault();
        S.renaming = null;
        await command({ cmd: 'rename', session_id: s.session_id, name: e.target.elements.n.value });
      } }, h('input', { name: 'n', value: s.name, 'aria-label': 'Recording name', required: true }), ' ', h('button', { type: 'submit' }, 'Save'))
      : h('strong', {}, s.name, isViewed ? ' (shown)' : '');
    const tabsCount = h('span', {}, isViewed ? String(S.tabs.size) : '…');
    if (!isViewed) countBySession('tabs', s.session_id).then((n) => { tabsCount.textContent = String(n); }, () => { tabsCount.textContent = '?'; });
    const status = active ? (S.rec.status === 'paused' ? '❚❚ paused' : '● recording') : '■ stopped';
    return h('li', { class: 'card' }, name,
      h('span', { class: 'muted' }, `${status} · ${new Date(s.started_at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })} · ${clock(dur)} · ${s.counters.events} hits · `, tabsCount, ' tabs'),
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => viewSession(s.session_id, 'live') }, 'Open'),
        h('button', { type: 'button', onclick: () => { S.renaming = s.session_id; renderSessions(); $('#views input[name="n"]')?.focus(); } }, 'Rename'),
        h('button', { type: 'button', onclick: () => exportSession(s, 'json') }, 'Export JSON'),
        h('button', { type: 'button', onclick: () => exportSession(s, 'csv') }, 'Export CSV'),
        h('button', { type: 'button', disabled: active, title: active ? 'Stop the recording before deleting it' : null, onclick: () => deleteSessionUi(s) }, 'Delete')));
  });
  views.replaceChildren(h('div', { class: 'view' }, usage, h('ol', { class: 'list' }, cards)));
}
// Journey report (T-015): the hits Live currently shows, as a self-contained HTML timeline.
async function exportReport() {
  const items = liveItems();
  if (!items.length) { toast('No hits to report with the current filters.'); return; }
  const focus = S.journeyFocus === 'any' ? 'all journeys' : (S.session?.journeys ?? []).find((j) => j.journey_id === S.journeyFocus)?.name;
  const filters = [S.pageHost && `site ${S.pageHost}`, S.server && `server ${S.server}`, S.callType && CALL_TYPES[S.callType][0], S.search && `search "${S.search}"`,
    profile() && S.onlyMatching && `profile ${profile().name}`, S.warningsOnly && 'warnings only'].filter(Boolean);
  const entries = liveEntries(items).filter((x) => x.type !== 'gap').map((x) => {
    if (x.type === 'nav') return { type: 'nav', label: navText(x.n) + (x.count > 1 ? ` ×${x.count}` : '') };
    if (x.type === 'log') return { type: 'nav', label: `Launch log ×${x.items.length}` };
    if (x.type === 'mark') return { type: 'mark', label: `${x.m.j.name} ${x.m.edge === 'start' ? 'started' : 'ended'} · ${fmtShort(x.ts)}` };
    return x;
  });
  toast('Building report…');
  try {
    const html = await buildReport({
      title: focus && focus !== 'all journeys' ? `${focus} · ${S.session.name}` : S.session.name,
      subtitle: [`${items.length} hits`, focus ? `journey: ${focus}` : null, filters.length ? `filters: ${filters.join(', ')}` : null,
        `recorded ${new Date(S.session.started_at).toLocaleString()}`, `generated ${new Date().toLocaleString()}`].filter(Boolean).join(' · '),
      entries, tabOf, shotFor, nameOf, callTypeLabel: (e) => CALL_TYPES[callType(e)][0],
    });
    download(html, 'text/html', `aajr-report-${fileSafe(focus && focus !== 'all journeys' ? focus : S.session.name)}-${new Date().toISOString().slice(0, 10)}.html`);
  } catch (e) {
    console.error('[aajr] report', e?.message);
    toast(`Report failed: ${e.message}`);
  }
}
async function deleteAllUi() {
  const hits = S.sessions.reduce((n, s) => n + (s.counters?.events ?? 0), 0);
  if (!(await confirmDialog(`Delete all ${S.sessions.length} recordings with ${hits} hits and their screenshots from this browser? This cannot be undone.`, 'Delete all'))) return;
  try {
    await send({ cmd: 'delete-all' });
    toast('All recordings deleted.');
    await refresh();
  } catch (e) { toast(`Could not delete: ${e.message}`); }
}
async function deleteSessionUi(s) {
  if (!(await confirmDialog(`Delete "${s.name}"? ${s.counters.events} hits are removed from this browser. This cannot be undone.`, 'Delete'))) return;
  try {
    await send({ cmd: 'delete', session_id: s.session_id });
    toast(`Deleted "${s.name}".`);
    await refresh();
  } catch (e) { toast(`Could not delete: ${e.message}`); }
}
function download(text, type, name) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// Export contracts: data-model.md §8.
async function exportSession(s, fmt) {
  const d = s.session_id === S.viewedId ? S : await sessionData(s.session_id);
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const base = `aajr-session-${fileSafe(s.name)}-${new Date(s.started_at).toISOString().slice(0, 10)}`;
  if (fmt === 'json') {
    const strip = ({ badge, ...t }) => t;
    download(JSON.stringify({
      format: 'aajr-session', format_version: 1, exported_at: iso(Date.now()),
      session: s, tabs: [...d.tabs.values()].map(strip), navigations: d.navs, requests: [...d.requests.values()], events: d.events,
    }, null, 2), 'application/json', `${base}.json`);
    return;
  }
  const cell = (v) => {
    let t = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@]/.test(t)) t = "'" + t;
    return `"${t.replace(/"/g, '""')}"`;
  };
  const cols = ['timestamp_iso', 'tab', 'source', 'hit_type', 'rsid', 'measurement_id', 'page_name', 'page_url', 'link_name', 'events', 'evars', 'props', 'products', 'parse_status', 'capture_id'];
  const rows = d.events.map((e) => [iso(e.timestamp), (d.tabs.get(e.tab_id) ?? NO_TAB).badge, e.source, e.hit_type, (e.rsid ?? []).join(','), e.measurement_id, e.page_name, e.page_url, e.link_name,
    e.events.map((x) => x.name).join(','), e.evars, e.props, e.products.map((p) => p.raw), e.parse_status, e.capture_id].map(cell).join(','));
  download('﻿' + [cols.join(','), ...rows].join('\r\n'), 'text/csv', `${base}.csv`);
}

// Settings
const saveProfiles = () => chrome.storage.local.set({ filterProfiles: S.profiles });
function lineErrors(text, check) {
  const lines = text.split('\n').map((l, i) => [l.trim(), i + 1]).filter(([l]) => l);
  const bad = lines.find(([l]) => !check(l));
  return { values: lines.map(([l]) => l), bad: bad?.[1] ?? null };
}
function renderSettings() {
  if (S.editingProfile) { renderProfileEditor(); return; }
  const st = S.settings;
  const err = h('span', { class: 'error', role: 'alert' });
  const custom = h('textarea', { id: 'custom', 'aria-describedby': 'custom-help' }, st.detection.custom_patterns.join('\n'));
  const masking = h('textarea', { id: 'masking', 'aria-describedby': 'masking-help', placeholder: 'eVar12\nemail\nxdm.identityMap.*' }, st.masking.rules.join('\n'));
  const raw = h('input', { type: 'checkbox', checked: st.retain_raw });
  const importInput = h('input', { type: 'file', accept: 'application/json,.json', 'aria-label': 'Import configuration file', onchange: (e) => importConfig(e.target.files[0]) });
  $('#views').replaceChildren(h('form', { class: 'view', onsubmit: async (e) => {
    e.preventDefault();
    const c = lineErrors(custom.value, (l) => { try { new URLPattern(l); return true; } catch { return false; } });
    if (c.bad) { err.textContent = `Pattern line ${c.bad} is not a valid URL pattern, e.g. https://*.example.com/collect*`; custom.focus(); return; }
    const m = lineErrors(masking.value, (l) => /^[\w.*[\]-]+$/.test(l));
    if (m.bad) { err.textContent = `Masking line ${m.bad}: use a parameter name or dotted path, * as wildcard.`; masking.focus(); return; }
    err.textContent = '';
    await saveSettings({ detection: { custom_patterns: c.values }, masking: { rules: m.values }, retain_raw: raw.checked });
    toast('Settings saved. They apply to new hits.');
  } },
  h('h3', { id: 'set-detection' }, 'Detection'),
  h('ul', {}, BUILT_IN_PATTERNS.map((p) => h('li', {}, h('code', {}, p.pattern), ' ', p.source))),
  h('div', { class: 'field' }, h('label', { for: 'custom' }, 'Custom tracking URL patterns'), custom, h('small', { id: 'custom-help' }, 'One URL pattern per line. Matching requests are kept even if they cannot be decoded.')),
  h('h3', { id: 'set-privacy' }, 'Privacy'),
  h('label', { class: 'field' }, h('span', {}, raw, ' Keep raw requests (URL query, headers, body)')),
  h('div', { class: 'field' }, h('label', { for: 'masking' }, 'Mask these variables'), masking, h('small', { id: 'masking-help' }, 'One name or path per line. Values are replaced by [masked] before saving and cannot be restored. Empty by default.')),
  err,
  h('div', { class: 'controls' }, h('button', { type: 'submit', class: 'primary' }, 'Save settings')),
  h('h3', { id: 'set-permissions' }, 'Permissions'),
  h('p', {}, S.permission ? 'All-sites access: granted.' : 'All-sites access: not granted yet. Chrome asks when you start a recording.'),
  h('h3', { id: 'set-profiles' }, 'Filter profiles'),
  S.profiles.length ? h('ul', {}, S.profiles.map((p) => h('li', {}, h('strong', {}, p.name), ' ',
    h('button', { type: 'button', class: 'link', onclick: () => { S.editingProfile = structuredClone(p); renderSettings(); } }, 'Edit'), h('br'),
    h('span', { class: 'muted mono' }, `include any: ${p.include_rules.map(ruleText).join('; ') || 'all'}${p.exclude_rules.length ? ` · exclude: ${p.exclude_rules.map(ruleText).join('; ')}` : ''}`)))) : h('p', { class: 'muted' }, 'No filter profiles yet.'),
  h('p', {}, h('button', { type: 'button', onclick: () => { S.editingProfile = { profile_id: crypto.randomUUID(), name: 'New profile', include_rules: [{ field: 'event', op: 'equals', value: '' }], exclude_rules: [], show_matching_only: true, created_at: Date.now(), updated_at: Date.now() }; renderSettings(); } }, '+ New filter profile')),
  h('h3', { id: 'set-launch' }, 'Adobe Launch'),
  h('p', { class: 'muted' }, 'The "Launch debug" option turns on Launch debug mode in recorded pages (_satellite.setDebug) and stores its console messages with the recording. A message belongs to the nearest hit of the same tab within the window below; all others are listed as separate "Launch log" items.'),
  h('div', { class: 'field' }, h('label', { for: 'launch-window' }, 'Attribution window (ms)'),
    h('input', { id: 'launch-window', type: 'number', min: 0, max: 10000, step: 100, value: String(S.settings.launch_window_ms ?? 1000),
      onchange: (e) => { const v = Math.min(10000, Math.max(0, Math.round(Number(e.target.value)) || 0)); e.target.value = String(v); saveSettings({ launch_window_ms: v }); } })),
  h('h3', { id: 'set-names' }, 'Adobe names'),
  adobeSection(),
  h('h3', { id: 'set-recordings' }, 'Recordings'),
  h('p', {}, h('button', { type: 'button', disabled: !!S.rec.active_session_id, title: S.rec.active_session_id ? 'Stop the recording first' : null, onclick: deleteAllUi }, 'Delete all recordings')),
  h('h3', { id: 'set-io' }, 'Import / export'),
  h('p', { class: 'muted' }, 'Settings and filter profiles as one JSON file. Import replaces items with the same id.'),
  h('div', { class: 'controls' }, h('button', { type: 'button', onclick: exportConfig }, 'Export configuration'), importInput)));
}
// Settings → Adobe names (ADR-0010). Network calls happen only on Load / Reload.
function adobeSection() {
  const box = h('div', { class: 'field' });
  const status = h('p', { class: 'muted', role: 'status' });
  const describe = () => {
    status.textContent = S.names
      ? `${Object.keys(S.names.dims).length} dimensions, ${Object.keys(S.names.metrics).length} metrics from ${S.names.rsid}, loaded ${new Date(S.names.fetched_at).toLocaleString()}.`
      : 'No names loaded.';
  };
  const curl = h('textarea', { id: 'adobe-curl', 'aria-describedby': 'adobe-help', placeholder: 'curl -H "Authorization: Bearer …" … https://…/reports/ranked' });
  const load = async (auth) => {
    status.textContent = 'Loading names from Adobe…';
    try {
      const names = await fetchNames(auth);
      await chrome.storage.local.set({ adobeNames: names });
      S.names = names;
      describe();
      toast('Adobe names loaded.');
    } catch (e) {
      console.error('[aajr] adobe names', e?.message);
      status.textContent = `Could not load names: ${e.message}`;
    }
  };
  const apiKey = h('input', { id: 'adobe-key', 'aria-describedby': 'adobe-key-help', autocomplete: 'off', placeholder: 'optional' });
  const show = h('input', { type: 'checkbox', checked: S.settings.show_names !== false, onchange: (e) => saveSettings({ show_names: e.target.checked }) });
  describe();
  box.append(
    h('label', { for: 'adobe-curl' }, 'Paste a Workspace request as cURL'), curl,
    h('small', { id: 'adobe-help' }, 'From Workspace: DevTools → Network → a reports request → Copy as cURL. The token is kept only until the browser closes; only the names are stored.'),
    h('label', { for: 'adobe-key' }, 'Developer Console client id (x-api-key)'), apiKey,
    h('small', { id: 'adobe-key-help' }, 'Only for analytics.adobe.io; the token must come from the same Console project.'),
    h('div', { class: 'controls' },
      h('button', { type: 'button', class: 'primary', onclick: async () => {
        let auth;
        try { auth = parseCurl(curl.value); } catch (e) { status.textContent = e.message; return; }
        auth.apiKey = apiKey.value.trim() || null;
        curl.value = '';
        apiKey.value = '';
        await chrome.storage.session.set({ adobeAuth: auth });
        await load(auth);
      } }, 'Load names'),
      h('button', { type: 'button', onclick: async () => {
        const { adobeAuth } = await chrome.storage.session.get('adobeAuth');
        if (!adobeAuth) { status.textContent = 'No token in this browser session. Paste the curl again.'; return; }
        await load(adobeAuth);
      } }, 'Reload'),
      h('button', { type: 'button', onclick: async () => { await chrome.storage.session.remove('adobeAuth'); toast('Token forgotten.'); } }, 'Forget token'),
      h('button', { type: 'button', onclick: async () => { await chrome.storage.local.remove('adobeNames'); S.names = null; describe(); } }, 'Delete names')),
    h('label', {}, show, ' Show Adobe names next to variables'),
    status);
  return box;
}
function renderProfileEditor() {
  const p = S.editingProfile;
  const err = h('p', { class: 'error', role: 'alert' });
  const exists = S.profiles.some((x) => x.profile_id === p.profile_id);
  $('#views').replaceChildren(h('div', { class: 'view' },
    h('label', { class: 'field' }, 'Profile name', h('input', { value: p.name, oninput: (e) => { p.name = e.target.value; } })),
    h('h3', {}, 'Include (any rule matches; none = all)'), rulesEditor(p.include_rules, 'Include'),
    h('h3', {}, 'Exclude (any rule matches removes the hit)'), rulesEditor(p.exclude_rules, 'Exclude'),
    h('label', { class: 'field' }, h('span', {}, h('input', { type: 'checkbox', checked: p.show_matching_only, onchange: (e) => { p.show_matching_only = e.target.checked; } }), ' Show matching only (off = highlight)')),
    err,
    h('div', { class: 'controls' },
      h('button', { type: 'button', class: 'primary', onclick: async () => {
        const msg = validateRules(p.include_rules) ?? validateRules(p.exclude_rules);
        if (msg) { err.textContent = msg; return; }
        p.name = p.name.trim() || 'Untitled profile';
        p.updated_at = Date.now();
        const i = S.profiles.findIndex((x) => x.profile_id === p.profile_id);
        if (i < 0) S.profiles.push(p); else S.profiles[i] = p;
        S.editingProfile = null;
        await saveProfiles();
        toast('Filter profile saved.');
        renderSettings();
      } }, 'Save'),
      h('button', { type: 'button', onclick: () => { S.editingProfile = null; renderSettings(); } }, 'Cancel'),
      exists ? h('button', { type: 'button', onclick: async () => {
        if (!(await confirmDialog(`Delete filter profile "${p.name}"? Recordings are not affected.`, 'Delete'))) return;
        S.profiles = S.profiles.filter((x) => x.profile_id !== p.profile_id);
        if (S.settings.active_filter_profile_id === p.profile_id) await saveSettings({ active_filter_profile_id: null });
        S.editingProfile = null;
        await saveProfiles();
        renderSettings();
      } }, 'Delete profile') : null)));
}
function exportConfig() {
  download(JSON.stringify({ format: 'aajr-config', format_version: 1, exported_at: new Date().toISOString(), settings: S.settings, filterProfiles: S.profiles }, null, 2),
    'application/json', 'aajr-config.json');
}
// Imported JSON is untrusted: validate shape and rules before saving.
async function importConfig(file) {
  if (!file) return;
  try {
    const j = JSON.parse(await file.text());
    if (j?.format !== 'aajr-config') throw new Error('not an aajr-config file');
    const isRules = (r) => Array.isArray(r) && r.every((x) => x && typeof x === 'object') && !validateRules(r);
    const profiles = (j.filterProfiles ?? []).filter((p) => typeof p?.profile_id === 'string' && typeof p.name === 'string' && isRules(p.include_rules) && isRules(p.exclude_rules))
      .map((p) => ({ profile_id: p.profile_id, name: p.name, include_rules: p.include_rules, exclude_rules: p.exclude_rules, show_matching_only: p.show_matching_only !== false, created_at: Number(p.created_at) || Date.now(), updated_at: Date.now() }));
    const merge = (list, items, key) => { for (const it of items) { const i = list.findIndex((x) => x[key] === it[key]); if (i < 0) list.push(it); else list[i] = it; } };
    merge(S.profiles, profiles, 'profile_id');
    const s = j.settings ?? {};
    const strings = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []);
    await saveSettings({
      detection: { custom_patterns: strings(s.detection?.custom_patterns).filter((p) => { try { new URLPattern(p); return true; } catch { return false; } }) },
      masking: { rules: strings(s.masking?.rules).filter((l) => /^[\w.*[\]-]+$/.test(l)) },
      retain_raw: s.retain_raw !== false,
      hidden: strings(s.hidden),
    });
    await chrome.storage.local.set({ filterProfiles: S.profiles });
    toast(`Imported ${profiles.length} filter profiles.`);
    renderSettings();
  } catch (e) { toast(`Import failed: ${e.message}`); }
}

// ---------- variable popover and pinned variables ----------
const KIND_LABEL = { ev: 'Event', evar: 'eVar', prop: 'Prop', list: 'List variable', hier: 'Hierarchy' };
const pinKey = (kind, name) => `${kind}:${name}`;
function valueOf(e, kind, name) {
  if (kind === 'ev') { const x = e.events.find((y) => y.name === name); return x ? x.value ?? '✓' : undefined; }
  const v = { evar: e.evars, prop: e.props, list: e.list_vars, hier: e.hierarchies }[kind]?.[name];
  return v === undefined ? undefined : String(plain(v) ?? '');
}
// Favorites: name=value chip on every hit row that sets it (T-006); other variables only appear as count pills.
function favChips(e, events) {
  return (S.settings.favorites ?? []).filter((key) => key.startsWith('ev:') === events).map((key) => {
    const i = key.indexOf(':'), kind = key.slice(0, i), name = key.slice(i + 1);
    const v = valueOf(e, kind, name);
    if (v === undefined) return null;
    return h('span', { class: 'fav-line', title: `${nameOf(kind, name) ?? name}: ${v}` },
      h('button', { type: 'button', class: `chip ${kind} chip-btn`, title: `${nameOf(kind, name) ?? name}: ${v}`, 'aria-haspopup': 'dialog', onclick: (ev) => openPopover(ev.currentTarget, kind, name) }, name),
      nameTag(kind, name),
      h('span', { class: 'fav-val' }, ` = ${v.length > 80 ? v.slice(0, 79) + '…' : v}`));
  });
}
async function toggleFav(kind, name) {
  const key = pinKey(kind, name);
  const favs = S.settings.favorites ?? [];
  await saveSettings({ favorites: favs.includes(key) ? favs.filter((k) => k !== key) : [...favs, key] });
  rerenderView();
}
async function toggleHidden(kind, name) {
  const key = pinKey(kind, name);
  const hidden = S.settings.hidden ?? [];
  await saveSettings({ hidden: hidden.includes(key) ? hidden.filter((k) => k !== key) : [...hidden, key] });
  rerenderView();
}
async function togglePin(kind, name) {
  const key = pinKey(kind, name);
  const pinned = S.settings.pinned ?? [];
  await saveSettings({ pinned: pinned.includes(key) ? pinned.filter((k) => k !== key) : [...pinned, key] });
  if (S.view === 'live') renderLiveList();
}
function closePopover() {
  const pop = $('#popover');
  if (pop.hidden) return;
  pop.hidden = true;
  S.popAnchor?.focus();
  S.popAnchor = null;
}
function openPopover(anchor, kind, name) {
  const pop = $('#popover');
  const pinned = (S.settings.pinned ?? []).includes(pinKey(kind, name));
  const fav = (S.settings.favorites ?? []).includes(pinKey(kind, name));
  const e = anchor.closest('[data-id]');
  const tabId = e?.closest('section')?.id.replace('hit-', '') || null;
  const hasLaunch = launchOn() && tabId && (kind === 'evar' || kind === 'prop') && rulesSettingVar(name, tabId).length > 0;
  pop.replaceChildren(
    h('div', {}, chip(kind, name), ' ', h('span', { class: 'muted' }, nameOf(kind, name) ?? KIND_LABEL[kind])),
    h('div', { class: 'actions' },
      h('button', { type: 'button', onclick: () => { closePopover(); togglePin(kind, name).then(() => toast(pinned ? `${name} unpinned.` : `${name} pinned to the top of Live.`)); } }, icon('pin'), pinned ? ' Unpin' : ' Pin'),
      h('button', { type: 'button', onclick: () => { closePopover(); toggleFav(kind, name).then(() => toast(fav ? `${name} removed from favorites.` : `${name} now shown on every hit.`)); } }, icon('star', { filled: fav }), fav ? ' Unfav' : ' Fav'),
      h('button', { type: 'button', title: 'Hide this from the expanded lists (still counted). Click "(n hidden)" at the section header to show it again.', onclick: () => { closePopover(); toggleHidden(kind, name).then(() => toast(isHidden(kind, name) ? `${name} hidden.` : `${name} visible again.`)); } }, icon(isHidden(kind, name) ? 'view' : 'eye-off'), isHidden(kind, name) ? ' Unhide' : ' Hide'),
      hasLaunch ? h('button', { type: 'button', onclick: () => { closePopover(); showVarDetails(name, tabId); } }, icon('link-external'), ' Trace') : null,
      h('button', { type: 'button', 'aria-label': 'Close', onclick: closePopover }, icon('close'))));
  showPopover(anchor);
  pop.querySelector('button').focus();
}
function showPopover(anchor, content) {
  const pop = $('#popover');
  if (content) pop.replaceChildren(...content);
  const frame = $('#panel').getBoundingClientRect(), r = anchor.getBoundingClientRect();
  pop.hidden = false;
  pop.style.top = `${r.bottom - frame.top + 4}px`;
  pop.style.left = `${Math.max(4, Math.min(r.left - frame.left, frame.width - pop.offsetWidth - 4))}px`;
  S.popAnchor = anchor;
}
document.addEventListener('click', (ev) => {
  if (!$('#popover').hidden && !ev.target.closest('#popover, .chip-btn, .title-btn, [title="Rename journey"]')) closePopover();
});
function renderPinned(events) {
  const box = $('#pinned');
  if (!box) return;
  const keys = S.settings.pinned ?? [];
  const pinNode = (key) => {
    const i = key.indexOf(':'), kind = key.slice(0, i), name = key.slice(i + 1);
    const history = events.filter((e) => valueOf(e, kind, name) !== undefined);
    const cells = history.map((e) => valueOf(e, kind, name));
    const last = cells.at(-1);
    const latest = last === undefined ? 'not seen' : last || '(empty)';
    const show = (anchor) => {
      if (history.length) showCellTip(anchor, history, cells, -1, history.length - 1);
      else showTipRows(anchor, kind, [[name, 'Not set in the shown hits.']]);
    };
    const summary = h('button', { type: 'button', class: 'pin-sum link', 'aria-describedby': 'pill-tip', 'aria-label': `${nameOf(kind, name) ?? name}: ${latest}. Show value history.`,
      onfocus: (ev) => show(ev.currentTarget), onblur: hidePillTip,
      onclick: (ev) => show(ev.currentTarget),
      onkeydown: (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); hidePillTip(); } } },
      chip(kind, name), nameTag(kind, name), ' = ',
      h('span', { class: 'pin-val' }, last === undefined ? h('span', { class: 'muted' }, latest) : latest));
    summary.addEventListener('mouseenter', () => { clearTimeout(tipT); tipT = setTimeout(() => show(summary), 120); });
    summary.addEventListener('mouseleave', hidePillTip);
    return h('div', { class: 'pin' }, summary,
      h('button', { type: 'button', class: 'link pin-x', 'aria-label': `Unpin ${name}`, onclick: () => { hidePillTip(); togglePin(kind, name); } }, icon('close', { size: 12 })));
  };
  box.replaceChildren(...keys.map(pinNode));
  $('#sect-pinned').hidden = !keys.length;
  updateStickyTop();
}

// ---------- hit detail (expands inline under its row; groups are <details>) ----------
// The expanded row sticks below the (sticky) toolbar while its details scroll by.
function updateStickyTop() {
  const v = $('#views');
  v.style.setProperty('--sticky-top', `${$('#views > .toolbar')?.offsetHeight ?? 0}px`);
}
new ResizeObserver(updateStickyTop).observe(document.body);
function rerenderView() {
  if (S.view === 'live') renderLiveList();
}
function focusRow(id) { $(`#views .row[data-id="${CSS.escape(id)}"] .row-main`)?.focus(); }
function toggleHit(id) {
  if (S.horizontal) return;
  S.expanded = S.expanded === id ? null : id;
  if (S.expanded) S.autoScroll = false;
  rerenderView();
  updateStickyTop();
  focusRow(id);
}
function longText(v) {
  v = String(v);
  if (v.length <= 200) return h('span', {}, v);
  const span = h('span', {}, v.slice(0, 200) + '… ');
  span.append(h('button', { type: 'button', class: 'link', onclick: (e) => { span.textContent = v; e.stopPropagation(); } }, 'Show all'));
  return span;
}
function valueNode(v) {
  if (v && typeof v === 'object' && 'raw' in v) {
    return h('span', {}, h('code', {}, v.raw), ' → ',
      v.resolved != null ? [longText(v.resolved), h('span', { class: 'ref' }, ` (from ${v.ref})`)] : h('span', { class: 'unresolved' }, `not in hit (${v.ref} set server-side or missing)`));
  }
  if (v && typeof v === 'object') return h('code', {}, JSON.stringify(v));
  if (v === '') return h('span', { class: 'muted' }, '(empty)');
  return longText(v);
}
const sortKeys = (o) => Object.keys(o).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
// Hidden variables (popover → Hide) are left out of the expanded lists, but counted. "(n hidden)" next to a section header shows them again
// (muted, so they can be unhidden from the popover); hovering it lists them.
const isHidden = (kind, name) => (S.settings.hidden ?? []).includes(pinKey(kind, name));
const hidden = (section) => (S.settings.hide_detail_sections ?? []).includes(section);
function hiddenToggle(kind, e) {
  const hid = tipRows(e, kind).filter(([name]) => name && isHidden(kind, name));
  if (!hid.length) return null;
  const on = S.revealed.has(kind);
  const b = h('button', { type: 'button', class: 'link hid-toggle', 'aria-pressed': String(on), title: on ? 'Hide them again' : 'Show them',
    onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); hidePillTip(); if (on) S.revealed.delete(kind); else S.revealed.add(kind); rerenderView(); } }, `(${hid.length} hidden)`);
  b.addEventListener('mouseenter', () => { clearTimeout(tipT); tipT = setTimeout(() => showTipRows(b, kind, hid), 120); });
  b.addEventListener('mouseleave', hidePillTip);
  return b;
}
function kv(obj, emptyText, kind, pinnable = true, tabId) {
  const all = sortKeys(obj ?? {});
  if (!all.length) return h('p', { class: 'muted' }, emptyText);
  const hides = kind && pinnable;
  const keys = hides && !S.revealed.has(kind) ? all.filter((k) => !isHidden(kind, k)) : all;
  if (!keys.length) return null;
  return h('dl', { class: 'kv' }, keys.map((k) => [
    h('dt', { class: hides && isHidden(kind, k) ? 'is-hidden' : '' },
      kind ? (pinnable ? varChip(kind, k) : chip(kind, k)) : k,
      kind && pinnable ? nameTag(kind, k) : null),
    h('dd', {}, Array.isArray(obj[k]) && obj[k].every((x) => typeof x !== 'object') ? obj[k].join(' | ') : valueNode(obj[k])),
  ]));
}
function hitDetail(e) {
  const r = S.requests.get(e.capture_id);
  const tab = tabOf(e);
  const copy = (txt, what) => h('button', { type: 'button', onclick: () => navigator.clipboard.writeText(txt).then(() => toast(`${what} copied.`), () => toast('Copy failed: clipboard not available.')) }, `Copy ${what}`);
  const na = (v) => v ?? h('span', { class: 'muted' }, 'not in hit');
  const row = ([k, v]) => [h('dt', {}, k), h('dd', {}, v)];
  const group = (key, label, ...content) => {
    const set = S.horizontal ? S.openGroupsH : S.openGroups;
    const d = h('details', { class: 'grp', open: set.has(key) }, h('summary', {}, label), ...content);
    d.dataset.group = key;
    d.addEventListener('toggle', () => {
      // Cmd/Ctrl held: the same group opens or closes in every column.
      if (modKey && S.horizontal) for (const o of document.querySelectorAll(`#live-list details[data-group="${key}"]`)) if (o.open !== d.open) o.open = d.open;
      if (S.horizontal && !S.matrix) requestAnimationFrame(() => alignColumns($('#live-list')));
      if (d.open) set.add(key); else set.delete(key); lsSet(S.horizontal ? 'aajr.groupsH' : 'aajr.groups', JSON.stringify([...set])); });
    return d;
  };
  const notice = e.parse_status !== 'complete'
    ? h('div', { class: 'notice ' + e.parse_status, role: 'note' }, h('strong', {}, icon(e.parse_status === 'partial' ? 'warn' : 'fail'), e.parse_status === 'partial' ? ' Partially decoded' : ' Not decoded'), h('ul', {}, e.parse_messages.map((m) => h('li', {}, m))))
    : null;
  const n = (o) => Object.keys(o ?? {}).length;
  const hidden = (name) => S.settings?.hide_detail_sections?.includes(name);
  const groups = [
    !hidden('overview') && group('overview', 'Overview', h('dl', { class: 'kv' }, [
      ['Time', `${fmtTime(e.timestamp)} (${new Date(e.timestamp).toISOString()})`], ['Source', SRC[e.source]], ['Method', `${e.request_method} · ${r?.request_type ?? '?'}`],
      ['Hit type', e.event_type ? `${e.hit_type} (${e.event_type})` : e.hit_type],
      ['Call type', CALL_TYPES[callType(e)][0]],
      e.source === 'websdk' ? ['Datastream', na(e.datastream_id)] : e.source === 'ga4' || e.source === 'universal' ? ['Measurement ID', na(e.measurement_id)] : ['RSID', e.rsid ? e.rsid.join(', ') : na(null)],
      ['Server', e.tracking_server], ['Page name', na(e.page_name)], ['Page URL', e.page_url ? longText(e.page_url) : na(null)],
      ['Referrer', e.referrer ? longText(e.referrer) : na(null)], e.link_name ? ['Link name', e.link_name] : null,
      ['Tab', `${tab.badge} · ${tab.title}`], ['Parse status', e.parse_status],
    ].filter(Boolean).map(row)), h('p', {}, copy(JSON.stringify(e, null, 2), 'JSON'))),
    group('events', [`Events (${e.events.length}) `, hiddenToggle('ev', e)], e.events.length ? h('dl', { class: 'kv kv-ev' }, e.events.filter((x) => S.revealed.has('ev') || !isHidden('ev', x.name)).map((x) => [h('dt', { class: isHidden('ev', x.name) ? 'is-hidden' : '' }, varChip('ev', x.name), nameTag('ev', x.name)), h('dd', {}, x.value != null ? String(x.value) : '✓', x.serial != null ? ` serial ${x.serial}` : '')])) : h('p', { class: 'muted' }, 'No events in this hit.')),
    !hidden('variables') && group('variables', `Variables (${n(e.evars) + n(e.props) + n(e.list_vars) + n(e.hierarchies)})`,
      h('h3', {}, `eVars (${n(e.evars)}) `, hiddenToggle('evar', e)), kv(e.evars, 'No eVars.', 'evar', true, e.tab_id),
      h('h3', {}, `Props (${n(e.props)}) `, hiddenToggle('prop', e)), kv(e.props, 'No props.', 'prop', true, e.tab_id),
      n(e.list_vars) ? [h('h3', {}, 'List variables ', hiddenToggle('list', e)), kv(e.list_vars, 'None.', 'list')] : null,
      n(e.hierarchies) ? [h('h3', {}, 'Hierarchies ', hiddenToggle('hier', e)), kv(e.hierarchies, 'None.', 'hier')] : null),
    n(e.context_data) ? group('context', `Context data (${n(e.context_data)})`, kv(e.context_data, 'None.')) : null,
    group('products', `Products (${e.products.length})`, e.products.length ? e.products.map((p, j) => h('div', { class: 'card' },
      h('strong', {}, `${j + 1}. ${p.product ?? '(no product id)'}`),
      h('dl', { class: 'kv' }, [['Category', na(p.category)], ['Quantity', na(p.quantity)], ['Price', na(p.price)]].map(row)),
      n(p.events) ? [h('h3', {}, 'Product events'), kv(p.events, 'None.', 'ev', false)] : null,
      n(p.evars) ? [h('h3', {}, 'Merchandising eVars'), kv(p.evars, 'None.', 'evar', false)] : null,
      h('pre', { class: 'wrap' }, p.raw))) : h('p', { class: 'muted' }, e.source === 'websdk' && e.xdm?.productListItems ? 'No AA products string. XDM productListItems are in XDM (not merged).' : 'No products in this hit.')),
    !hidden('ids') && group('ids', `Visitor IDs & other (${n(e.visitor_ids) + n(e.other_params)})`,
      h('h3', {}, 'Visitor IDs'), kv(e.visitor_ids, 'None in this hit.'), h('h3', {}, 'Other parameters'), kv(e.other_params, 'None.')),
    e.xdm && !hidden('xdm') ? group('xdm', 'XDM', h('p', { class: 'muted' }, 'Original XDM, not merged into Analytics variables (mapping happens in the datastream).'), h('pre', {}, JSON.stringify(e.xdm, null, 2))) : null,
    !hidden('raw') && group('raw', 'Raw request', rawRequest(r, copy, row)),
    launchOn() && launchSplit().byHit.has(e.event_id) && launchRules(launchSplit().byHit.get(e.event_id), e.tab_id).length ? group('launchrules', `Launch rules (${launchRules(launchSplit().byHit.get(e.event_id), e.tab_id).length})`,
      launchRules(launchSplit().byHit.get(e.event_id), e.tab_id).map(({ name, rule }) => {
        const src = rule ? rule.block || rule.code : '';
        const vars = [...new Set(src.match(VARS) ?? [])];
        return h('details', { class: 'logitem' }, [
          h('summary', { class: 'logitem-sum' }, `${name}${rule ? '' : ' (container not read)'}`),
          rule ? h('p', { class: 'muted' }, [`Events: ${rule.events.join(', ') || '–'} · Conditions: ${rule.conditions.join(', ') || '–'}${vars.length ? ` · Touches: ${vars.join(', ')}` : ''}${rule.block ? '' : ' · code from runtime (may be minified)'}`]) : null,
          src ? h('pre', { class: 'launch-log' }, src) : h('p', { class: 'muted' }, 'No code found for this rule.')]);
      })) : null,
    launchOn() && launchSplit().byHit.has(e.event_id) ? group('launch', `Launch debug (${launchSplit().byHit.get(e.event_id).length})`, (() => {
      let searchQ = '', levelF = '';
      const items = launchSplit().byHit.get(e.event_id);
      const container = h('div', { class: 'log-items' }, items.map((m) => logItem(m, '', '')));
      const refreshFilter = () => {
        container.replaceChildren(...items.filter((m) => logItem(m, searchQ, levelF)).map((m) => logItem(m, searchQ, levelF)));
      };
      const input = h('input', { type: 'text', placeholder: 'Search...', onkeyup: (ev) => { searchQ = ev.target.value.toLowerCase(); refreshFilter(); } });
      const levels = ['log', 'debug', 'info', 'warn', 'error'];
      const levelCounts = Object.fromEntries(levels.map((lvl) => [lvl, items.filter((m) => m.level === lvl).length]));
      const levelButtons = levels.map((lvl) => {
        const btn = h('button', { type: 'button', class: 'log-level-btn', title: lvl, onclick: () => { levelF = levelF === lvl ? '' : lvl; btn.classList.toggle('active', levelF === lvl); refreshFilter(); } }, lvl === 'log' ? '○' : lvl === 'debug' ? '→' : lvl === 'info' ? 'ⓘ' : lvl === 'warn' ? '⚠' : '✕', ` ${levelCounts[lvl]}`);
        return btn;
      });
      const wrapper = h('div', { class: 'log-wrapper' }, h('div', { class: 'log-search' }, h('div', { class: 'log-search-input' }, input), h('div', { class: 'log-level-filter' }, levelButtons)), container);
      return wrapper;
    })()) : null,
  ];
  return h('div', { class: 'hit-detail', role: 'region', 'aria-label': 'Hit details' }, notice, groups);
}
function rawRequest(r, copy, row) {
  if (!r) return h('p', { class: 'muted' }, 'Raw request not found.');
  let search = [];
  try { search = [...new URL(r.url).searchParams]; } catch { /* keep empty */ }
  const result = r.result ? (r.result.status_code != null ? String(r.result.status_code) : r.result.error) : 'not observed';
  const b = r.available_body;
  const bodyText = () => { if (b.encoding === 'base64') return `(binary, base64) ${b.data}`; try { return JSON.stringify(JSON.parse(b.data), null, 2); } catch { return b.data; } };
  return [h('dl', { class: 'kv' }, [['Method', r.method], ['Type', r.request_type], ['Capture', r.capture_method], ['Result', result], ['Initiator', r.initiator ?? '—'], ['Capture ID', r.capture_id]].map(row)),
    h('h3', {}, 'URL'), h('pre', { class: 'wrap' }, r.url), h('p', {}, copy(r.url, 'URL')),
    search.length ? [h('h3', {}, 'Query parameters (in order)'), h('pre', {}, search.map(([k, v]) => `${k}=${v}`).join('\n'))] : null,
    h('h3', {}, 'Headers available to the extension'),
    r.available_headers ? h('dl', { class: 'kv' }, r.available_headers.map((x) => row([x.name, x.value]))) : h('p', { class: 'muted' }, 'Not recorded (raw retention off or not observed).'),
    h('p', { class: 'muted' }, 'Cookie and authorization headers are never captured.'),
    h('h3', {}, 'Body'),
    !b ? h('p', { class: 'muted' }, r.method === 'GET' ? 'No body (GET).' : 'Not recorded (raw retention off).')
      : b.kind === 'unavailable' ? h('p', { class: 'unresolved' }, `Body not exposed by the browser for this request${b.note ? ` (${b.note})` : ''}.`)
        : [h('p', { class: 'muted' }, b.content_type ?? 'content type unknown'), h('pre', {}, bodyText())]];
}

// ---------- misc ----------
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { t.hidden = true; }, 2600);
}
function confirmDialog(text, okLabel) {
  const d = $('#confirm');
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    const finish = (v) => { d.close(); resolve(v); };
    $('#confirm-ok').onclick = () => finish(true);
    $('#confirm-cancel').onclick = () => finish(false);
    d.oncancel = () => resolve(false);
    d.showModal();
    $('#confirm-cancel').focus();
  });
}

// Re-render data views after store changes, but never while the user is editing.
async function refresh() {
  const before = S.events.length;
  await loadSessions();
  await loadViewed();
  renderHeader();
  if (S.events.length > before) $('#announce').textContent = `${S.events.length} hits.`;
  if (S.settingsOpen) return;
  // The journey select lives in the toolbar, so a new journey needs a full Live render.
  const journeys = (S.session?.journeys ?? []).map((j) => j.name).join('\n');
  if (S.view === 'live') { if ($('#live-list') && journeys === S.journeyCount) renderLiveList(); else renderLive(); }
  S.journeyCount = journeys;
  if (S.view === 'sessions' && !S.renaming) renderSessions();
}
let refreshT;
const scheduleRefresh = () => { clearTimeout(refreshT); refreshT = setTimeout(() => refresh().catch((e) => console.error('[aajr] refresh', e?.message)), 150); };

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'changed' && (msg.session_id == null || msg.session_id === S.viewedId || !S.sessions.some((s) => s.session_id === msg.session_id))) scheduleRefresh();
});
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch.recordingState) {
    const prev = S.rec.active_session_id;
    S.rec = ch.recordingState.newValue ?? { active_session_id: null, status: null };
    if (S.rec.active_session_id && S.rec.active_session_id !== prev && S.viewedId === prev) S.viewedId = S.rec.active_session_id;
    scheduleRefresh();
  }
  if (ch.health) { S.health = ch.health.newValue ?? null; renderHeader(); }
  if (ch.settings) {
    S.settings = { ...structuredClone(DEFAULT_SETTINGS), ...ch.settings.newValue };
    // Favorites or pins changed in the other surface (side panel / DevTools tab).
    if (S.view === 'live' && !S.settingsOpen) rerenderView();
  }
  if (ch.filterProfiles) S.profiles = ch.filterProfiles.newValue ?? [];
  if (ch.adobeNames) S.names = ch.adobeNames.newValue ?? null;
});
chrome.permissions.onAdded.addListener(() => { S.permission = true; renderHeader(); });
chrome.permissions.onRemoved.addListener(() => { chrome.permissions.contains({ origins: ['<all_urls>'] }).then((v) => { S.permission = v; renderHeader(); }); });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#popover').hidden) { e.preventDefault(); closePopover(); return; }
  if (e.key !== 'Escape' || S.expanded == null || $('#confirm').open) return;
  e.preventDefault();
  toggleHit(S.expanded);
});

(async () => {
  try {
    await loadConfig();
    await loadSessions();
    await loadViewed();
    if (!loadViewState()) S.onlyMatching = profile()?.show_matching_only ?? true;
    try { const b = JSON.parse(lsGet('aajr.baseline') ?? 'null'); if (b?.s === S.viewedId && typeof b.id === 'string') S.baseline = b.id; } catch { /* no stored baseline */ }
  } catch (e) {
    console.error('[aajr] load', e?.name, e?.message);
    S.banner = { text: 'Could not open the local recording database. Details in the console.', action: null };
  }
  if (!['live', 'sessions'].includes(S.view)) S.view = 'live';
  renderAll();
})();
