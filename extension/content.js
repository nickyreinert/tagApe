// Content script (T-013): reports user interactions so the worker can screenshot the tab before the page reacts.
// Sends nothing unless a recording is running with screenshots enabled. With "Launch debug" on it also relays the Adobe Launch
// console messages that launch-main.js (page context) collects; it reads nothing else from the page.
(() => {
  let enabled = false;
  let last = 0;
  const update = (settings, rec) => { enabled = !!settings?.screenshots && rec?.status === 'recording'; };
  let settings = null, rec = null;
  chrome.storage.local.get(['settings', 'recordingState']).then((r) => { settings = r.settings; rec = r.recordingState; update(settings, rec); }, () => {});
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.settings) settings = ch.settings.newValue;
    if (ch.recordingState) rec = ch.recordingState.newValue;
    update(settings, rec);
  });
  const report = (ev) => {
    if (!enabled || Date.now() - last < 600) return;
    last = Date.now();
    const msg = { type: 'interaction' };
    // Click position as a fraction of the viewport, so the panel can mark it on the screenshot at any size.
    if (ev.type === 'pointerdown' && innerWidth > 0 && innerHeight > 0) msg.pos = { x: ev.clientX / innerWidth, y: ev.clientY / innerHeight }, msg.click_ts = Date.now();
    // After an extension reload this orphaned script throws synchronously ("Extension context invalidated").
    try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch { enabled = false; }
  };
  // Adobe Launch debug: switch debug mode on/off in the page and relay its console messages to the worker.
  let queue = [], flushT = null;
  const flush = () => {
    flushT = null;
    const msgs = queue.splice(0, 100);
    if (queue.length) flushT = setTimeout(flush, 250);
    try { chrome.runtime.sendMessage({ type: 'launch-log', msgs }).catch(() => {}); } catch { queue = []; }
  };
  document.addEventListener('tagape:launch', (ev) => {
    try { queue.push(JSON.parse(ev.detail)); } catch { return; }
    if (queue.length > 500) queue.splice(0, queue.length - 500);
    flushT ??= setTimeout(flush, 250);
  });
  document.addEventListener('tagape:inventory', (ev) => {
    let inv;
    try { inv = JSON.parse(ev.detail); } catch { return; }
    try { chrome.runtime.sendMessage({ type: 'launch-inventory', inv }).catch(() => {}); } catch { /* orphaned script */ }
  });
  let sentDebug = null;
  const syncDebug = () => {
    const on = !!settings?.launch_debug;
    if (on === sentDebug) return;
    sentDebug = on;
    document.dispatchEvent(new CustomEvent('tagape:cmd', { detail: JSON.stringify({ debug: on }) }));
  };
  chrome.storage.local.get('settings').then(() => syncDebug(), () => {});
  chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.settings) syncDebug(); });
  addEventListener('pointerdown', report, true);
  addEventListener('keydown', report, true);
})();
