// Browser regression fixture: real DOM and IndexedDB, local Chrome API doubles, no tracking requests.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

async function browserChecks() {
  const results = [];
  window.liveCheck = { status: 'running', results };
  const assert = (condition, label) => {
    if (!condition) throw new Error(label);
    results.push(label);
  };
  const until = async (predicate) => {
    for (let i = 0; i < 100; i += 1) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error('Timed out waiting for the UI');
  };
  const event = () => {
    const listeners = [];
    return { addListener: (fn) => listeners.push(fn), fire: (...args) => listeners.map((fn) => fn(...args)) };
  };
  try {
    if (location.hostname !== '127.0.0.1' || globalThis.chrome?.runtime?.id) throw new Error('Run only in the local test fixture.');
    localStorage.clear();
    const html = new DOMParser().parseFromString(await (await fetch('/extension/sidepanel.html')).text(), 'text/html');
    document.body.replaceChildren(...html.body.children);
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/extension/sidepanel.css';
    document.head.append(css);
    const { run, req, bySession, getSession, deleteAllSessions, DEFAULT_SETTINGS } = await import('/extension/lib/store.js');
    await deleteAllSessions();
    const data = { settings: { ...DEFAULT_SETTINGS, favorites: ['evar:eVar1', 'ev:event1'], pinned: ['evar:eVar2'] } };
    const onChanged = event(), onMessage = event(), onBeforeRequest = event();
    const local = {
      get: async (keys) => Object.fromEntries((typeof keys === 'string' ? [keys] : keys).filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
      set: async (patch) => {
        const changes = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { newValue: structuredClone(v), oldValue: data[k] }]));
        Object.assign(data, structuredClone(patch));
        onChanged.fire(changes, 'local');
      },
    };
    globalThis.chrome = {
      storage: { local, onChanged },
      runtime: { id: 'live-check', onMessage, sendMessage: (msg) => new Promise((resolve) => {
        const responses = onMessage.fire(msg, { id: 'live-check' }, resolve);
        if (!responses.includes(true)) resolve({});
      }) },
      permissions: { contains: async () => true, onAdded: event(), onRemoved: event() },
      tabs: { onRemoved: event(), onUpdated: event(), get: async () => ({ id: 1, title: 'Fixture', url: 'https://example.test/' }) },
      webRequest: { onBeforeRequest, onSendHeaders: event(), onCompleted: event(), onErrorOccurred: event() },
      webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
      sidePanel: { setPanelBehavior: async () => {} },
    };
    await import('/extension/background.js');
    const command = async (msg) => {
      const response = await chrome.runtime.sendMessage(msg);
      if (!response.ok) throw new Error(response.error);
      return response;
    };
    const { session_id: sid } = await command({ cmd: 'start' });
    const { session_id: other } = await command({ cmd: 'start' });
    await command({ cmd: 'stop' });
    // Keep a second recording to verify that clear never crosses session boundaries.
    const { session_id: active } = await command({ cmd: 'start' });
    const start = Date.now();
    const hit = (i, type, value, tab = 'tab-a') => ({
      event_id: `hit-${i}`, capture_id: `capture-${i}`, session_id: active, tab_id: tab, timestamp: start + i, seq: i,
      source: 'appmeasurement', hit_type: type, page_name: `Page ${i}`, page_url: 'https://example.test/',
      link_name: type === 'page_view' ? null : 'Click', tracking_server: 'metrics.example.test', parse_status: 'complete',
      events: [{ name: 'event1' }], evars: { eVar1: String(i), ...(value === undefined ? {} : { eVar2: value }) },
      props: {}, list_vars: {}, hierarchies: {}, products: [], other_params: {}, visitor_ids: {},
    });
    const hits = [
      hit(0, 'link_custom', 'before'), hit(1, 'page_view', 'first'),
      hit(2, 'link_custom', 'middle'), { ...hit(3, 'websdk_event', 'latest'), source: 'websdk', event_type: 'decisioning.propositionDisplay' },
      hit(4, 'page_view'), hit(5, 'link_custom', undefined, 'tab-b'),
    ];
    await run(['events', 'tabs', 'sessions'], 'readwrite', async (t) => {
      for (const e of hits) t.objectStore('events').put(e);
      t.objectStore('events').put({ ...hit(99, 'page_view', 'other'), event_id: 'other-hit', session_id: other });
      for (const [tab_id, browser_tab_id] of [['tab-a', 1], ['tab-b', 2]]) {
        t.objectStore('tabs').put({ tab_id, session_id: active, browser_tab_id, title: tab_id, created_at: start });
      }
      const s = await req(t.objectStore('sessions').get(active));
      s.counters.events = hits.length;
      t.objectStore('sessions').put(s);
    });
    localStorage.setItem('aajr.viewed', active);
    await import('/extension/sidepanel.js');
    await until(() => document.querySelectorAll('.row').length === 6);
    const checkbox = () => [...document.querySelectorAll('.toolbar label')].find((el) => el.textContent.includes('Collapse Non-Page View Events')).querySelector('input');
    const deleteHits = () => document.querySelector('#hdr button[aria-label^="Delete all hits"]');
    checkbox().click();
    assert(document.querySelectorAll('.row').length === 2, 'Rows retain page views and collapse all non-page-view types');
    assert(document.querySelectorAll('.run-toggle').length === 3, 'Runs include leading events and separate tabs');
    assert(document.querySelector('.pin-val').textContent === 'latest', 'Pin shows latest set value, skipping unset hits');
    document.querySelector('.pin-sum').focus();
    assert(!document.querySelector('#pill-tip').hidden && document.querySelector('#pill-tip').textContent.includes('before'), 'Pin focus shows existing value history');
    document.querySelector('.pin-sum').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert(document.querySelector('#pill-tip').hidden, 'Escape dismisses pin history');
    document.querySelectorAll('.run-toggle')[1].click();
    assert(document.querySelectorAll('.row').length === 4, 'Expanding a run reveals its hits');
    const layout = (title) => document.querySelector(`button[title="${title}"]`).click();
    layout('One column per hit, left to right');
    assert(checkbox().checked && document.querySelectorAll('.hcol').length === 4, 'Column view preserves collapse and expansion');
    layout('Compare: variables as rows, hits as columns');
    assert(checkbox().checked && document.querySelectorAll('.base-btn').length === 4, 'Matrix preserves collapse and expansion');
    const labels = [...document.querySelectorAll('tr.favorite .mx-label')].map((el) => el.textContent);
    assert(labels.length === 2 && labels.some((s) => s.includes('eVar1')) && labels.some((s) => s.includes('event1')), 'Matrix highlights favorite dimension and event rows only');
    assert(!document.querySelector('.pin details') && !document.querySelector('.pin').textContent.includes('values'), 'Pinned value has no expandable count');
    document.querySelectorAll('.base-btn')[0].click();
    assert(document.querySelector('tr.favorite td.diff'), 'Favorite rows preserve changed-cell styling');
    document.querySelectorAll('.run-toggle')[1].click();
    assert(document.querySelectorAll('.base-btn').length === 2, 'Matrix run collapses back to its summary column');
    layout('One row per hit');
    assert(document.querySelectorAll('.row').length === 2, 'Matrix collapse is preserved in rows');
    // A new hit extends an existing run without losing its expansion.
    document.querySelectorAll('.run-toggle')[2].click();
    await run(['events'], 'readwrite', (t) => t.objectStore('events').put(hit(6, 'link_custom', '', 'tab-b')));
    await chrome.runtime.sendMessage({ type: 'changed', session_id: active });
    await until(() => document.querySelector('.pin-val')?.textContent === '(empty)');
    assert(document.querySelectorAll('.row').length === 4, 'Expanded run stays expanded for incoming hits');
    assert(JSON.parse(localStorage.getItem('aajr.viewState')).collapseNonPage, 'Collapse choice is persisted');
    // Seed each related store so clear checks the actual IndexedDB transaction.
    await run(['requests', 'navigations', 'screenshots'], 'readwrite', (t) => {
      t.objectStore('requests').put({ capture_id: 'request', session_id: active, dedup_key: 'fixture' });
      t.objectStore('navigations').put({ navigation_id: 'nav', session_id: active, tab_id: 'tab-a', started_at: start, kind: 'document', url: 'https://example.test/' });
      t.objectStore('screenshots').put({ shot_id: 'shot', session_id: active, tab_id: 'tab-a', timestamp: start, image: new Blob() });
    });
    const missing = await chrome.runtime.sendMessage({ cmd: 'clear' });
    assert(!missing.ok && (await bySession('events', active)).length === 7, 'Missing session ID is rejected without deleting data');
    const unknown = await chrome.runtime.sendMessage({ cmd: 'clear', session_id: 'missing' });
    assert(!unknown.ok && (await bySession('events', other)).length === 1, 'Unknown session is rejected and other recordings are preserved');
    deleteHits().click();
    await until(() => document.querySelector('#confirm').open);
    document.querySelector('#confirm-cancel').click();
    assert((await bySession('events', active)).length === 7, 'Cancel leaves hits intact');
    layout('Compare: variables as rows, hits as columns');
    deleteHits().click();
    await until(() => document.querySelector('#confirm').open);
    document.querySelector('#confirm-ok').click();
    await until(() => document.querySelector('#toast').textContent === 'Hits deleted.');
    for (const store of ['events', 'requests', 'tabs', 'navigations', 'screenshots']) {
      assert((await bySession(store, active)).length === 0, `Clear removes ${store}`);
    }
    assert((await getSession(active)).status === 'recording' && data.recordingState.active_session_id === active, 'Clear keeps active recording running');
    assert((await getSession(active)).counters.events === 0 && (await bySession('events', other)).length === 1, 'Clear resets counters and preserves other sessions');
    onBeforeRequest.fire({ requestId: 'new-hit', tabId: 1, timeStamp: Date.now(), method: 'GET', url: 'https://metrics.example.test/b/ss/test/1/JS-2.0/s123?pageName=AfterClear&v1=after' });
    await until(async () => (await bySession('events', active)).length === 1);
    assert((await getSession(active)).counters.events === 1 && (await bySession('tabs', active)).length === 1, 'Capture after clear recreates tab and counts new hits');
    await command({ cmd: 'stop' });
    await command({ cmd: 'clear', session_id: active });
    assert((await getSession(active)).status === 'stopped' && (await bySession('events', active)).length === 0, 'Stopped recording can also be cleared');
    assert(await getSession(sid), 'Unrelated empty recording is preserved');
    // Put the toast over sticky matrix cells and check the rendered hit-test, not only z-index.
    await run(['events'], 'readwrite', (t) => t.objectStore('events').put({
      ...hit(8, 'page_view', 'visible'), session_id: active,
      evars: { ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`eVar${i + 1}`, `value ${i + 1}`])), eVar2: 'visible' },
    }));
    await chrome.runtime.sendMessage({ type: 'changed', session_id: active });
    await until(() => document.querySelector('.matrix'));
    const toast = document.querySelector('#toast');
    // Keep the overlap inside the matrix even when the recording footer wraps.
    const listBottom = document.querySelector('#live-list').getBoundingClientRect().bottom;
    toast.style.bottom = `${innerHeight - listBottom + 4}px`;
    toast.hidden = false;
    toast.textContent = 'Could not delete: regression fixture message';
    const rect = toast.getBoundingClientRect();
    toast.hidden = true;
    assert(document.elementFromPoint(rect.left + 15, rect.top + 10)?.closest('.mx-label'), 'Toast test point overlaps the sticky matrix label column');
    toast.hidden = false;
    assert(document.elementFromPoint(rect.left + 15, rect.top + 10) === toast, 'Toast renders above sticky matrix labels');
    toast.style.removeProperty('bottom');
    toast.hidden = true;

    layout('One column per hit, left to right');
    document.querySelector('#live-list').scrollLeft = 0;
    const summary = document.querySelector('.hcol .grp > summary');
    const summaryRect = summary.getBoundingClientRect();
    const x = summaryRect.left + summaryRect.width / 2;
    const y = summaryRect.top + summaryRect.height / 2;
    assert(document.elementFromPoint(x, y)?.closest('summary') === summary, 'Toast test point overlaps a column detail summary');
    toast.style.top = `${y - 10}px`;
    toast.style.bottom = 'auto';
    toast.hidden = false;
    assert(document.elementFromPoint(x, y) === toast, 'Toast renders above sticky column details');
    toast.style.removeProperty('top');
    toast.style.removeProperty('bottom');

    layout('Compare: variables as rows, hits as columns');
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (msg) => msg.cmd === 'clear' ? Promise.resolve({ ok: false, error: 'Unknown command clear' }) : send(msg);
    await until(() => !deleteHits().disabled);
    deleteHits().click();
    await until(() => document.querySelector('#confirm').open);
    document.querySelector('#confirm-ok').click();
    await until(() => toast.textContent.includes('reload the extension'));
    assert(!toast.hidden && (await bySession('events', active)).length === 1, 'Outdated worker returns actionable reload guidance without deleting data');
    chrome.runtime.sendMessage = send;

    await run(['events', 'navigations', 'sessions'], 'readwrite', async (t) => {
      for (const [i, tab] of [[10, 'tab-a'], [12, 'tab-a'], [14, 'tab-a'], [16, 'tab-a'], [18, 'tab-b']]) {
        t.objectStore('events').put(hit(i, 'link_custom', 'boundary', tab));
      }
      t.objectStore('navigations').put({
        navigation_id: 'route', session_id: active, tab_id: 'tab-a', started_at: start + 11, kind: 'history', url: 'https://example.test/next',
      });
      const session = await req(t.objectStore('sessions').get(active));
      session.pauses = [{ from: start + 13, to: start + 13 }];
      session.journeys = [{ journey_id: 'journey', name: 'Journey', from: start + 15, to: null }];
      t.objectStore('sessions').put(session);
    });
    await chrome.runtime.sendMessage({ type: 'changed', session_id: active });
    const runs = () => [...document.querySelectorAll('.run-toggle')].map((button) => button.dataset.run);
    await until(() => runs().length === 5);
    const matrixRuns = runs();
    layout('One column per hit, left to right');
    assert(runs().join() === matrixRuns.join(), 'Columns and matrix preserve navigation, pause, journey and tab boundaries');
    layout('One row per hit');
    assert(runs().join() === matrixRuns.join(), 'Rows use the same run boundaries as columns and matrix');

    const seedHit = (session_id, i) => run(['events'], 'readwrite', (t) => {
      t.objectStore('events').put({ ...hit(i, 'page_view', 'clear target'), session_id });
    });
    const { session_id: viewed } = await command({ cmd: 'start' });
    await seedHit(viewed, 30);
    await until(() => document.querySelector('.viewing button'));
    document.querySelector('.viewing button').click();
    await until(() => document.querySelector('.row[data-id="hit-30"]') && !deleteHits().disabled);
    deleteHits().click();
    await until(() => document.querySelector('#confirm').open);
    const { session_id: replacement } = await command({ cmd: 'start' });
    await seedHit(replacement, 31);
    await chrome.runtime.sendMessage({ type: 'changed', session_id: replacement });
    await until(() => document.querySelector('.viewing button'));
    document.querySelector('.viewing button').click();
    await until(() => document.querySelector('.row[data-id="hit-31"]'));
    document.querySelector('#confirm-ok').click();
    await until(async () => (await bySession('events', viewed)).length === 0);
    assert((await bySession('events', replacement)).length === 1, 'Confirmation deletes the original recording’s hits after the view changes');
    window.liveCheck.status = 'passed';
  } catch (error) {
    document.querySelector('dialog[open]')?.close();
    window.liveCheck.status = 'failed';
    window.liveCheck.error = error.stack;
    console.error(error);
  }
  const summary = document.createElement('h1');
  summary.textContent = window.liveCheck.status === 'passed'
    ? `Live checks passed (${results.length} assertions)`
    : `Live checks failed after ${results.length} assertions: ${window.liveCheck.error.split('\n')[0]}`;
  const output = document.createElement('pre');
  output.id = 'test-results';
  output.textContent = JSON.stringify(window.liveCheck, null, 2);
  const report = document.createElement('section');
  report.style.cssText = 'position:fixed;inset:10px;overflow:auto;z-index:100;background:#fff;color:#111;padding:12px';
  report.append(summary, output);
  document.body.append(report);
}

const root = new URL('../', import.meta.url);
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  if (path === '/') {
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><html lang="en"><title>Live regression checks</title><body><script type="module">(${browserChecks.toString()})();</script></body></html>`);
    return;
  }
  if (!/^\/extension\/(?:lib\/)?[\w-]+\.(?:js|css|html)$/.test(path)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const bytes = await readFile(fileURLToPath(new URL(path.slice(1), root)));
    response.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html');
    response.end(bytes);
  } catch (error) {
    console.error('check-live: could not serve fixture asset', path, error.code);
    response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1', () => console.log(`check-live: open http://127.0.0.1:${server.address().port}/ in a browser; window.liveCheck contains the result. Stop with Ctrl+C.`));
