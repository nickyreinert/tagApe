// Page-context script (world MAIN): switches Adobe Launch debug mode on/off and reports its console messages to content.js.
// Inactive until content.js sends a command, so pages are left untouched while "Launch debug" is off.
(() => {
  if (window.__tagapeLaunch) return;
  window.__tagapeLaunch = true;
  const MARK = 'tagape.launchdebug';
  const LEVELS = ['log', 'info', 'debug', 'warn', 'error'];
  // Launch prints its prefix as styled text (%c), e.g. "[Launch] Rule ... fired"; the other patterns cover its rule/condition/action lines.
  const LAUNCH = /^\s*(\[?Launch\]?|\[alloy\]|SATELLITE:|(Rule|Condition|Action|Event|Data element|Cookie|Property)\b.*["'])/i;
  let capture = false, patched = false, poll = null;
  const text = (args) => {
    const [first, ...rest] = args;
    if (typeof first !== 'string') return args.map((a) => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); } }).join(' ');
    const styles = (first.match(/%c/g) ?? []).length;
    return [first.replace(/%c/g, ''), ...rest.slice(styles).map((a) => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); } })].join(' ').trim();
  };
  const patch = () => {
    if (patched) return;
    patched = true;
    for (const level of LEVELS) {
      const orig = console[level];
      console[level] = function (...args) {
        if (capture) {
          try {
            const t = text(args);
            if (LAUNCH.test(t)) document.dispatchEvent(new CustomEvent('tagape:launch', { detail: JSON.stringify({ ts: Date.now(), level, text: t.slice(0, 2000) }) }));
          } catch { /* never break the page's own logging */ }
        }
        return orig.apply(this, args);
      };
    }
  };
  // Reads the container (rules, data elements) so the panel can show the code behind each hit. Function bodies are sent as source text.
  const libUrl = () => [...document.scripts].map((el) => el.src).find((u) => /assets\.adobedtm\.com|\/launch-[^/]*\.js/i.test(u) && /launch-[^/]*\.js/i.test(u)) ?? '';
  const ser = (v) => JSON.parse(JSON.stringify(v ?? null, (_k, x) => (typeof x === 'function' ? String(x).slice(0, 30000) : x)));
  const inventory = () => {
    const c = window._satellite?._container;
    if (!c || !Array.isArray(c.rules)) return false;
    try {
      const rules = c.rules.map((r) => ({ name: r.name, events: ser(r.events), conditions: ser(r.conditions), actions: ser(r.actions) }));
      const dataElements = Object.entries(c.dataElements ?? {}).map(([name, d]) => ({ name, settings: ser(d?.settings), modulePath: d?.modulePath }));
      document.dispatchEvent(new CustomEvent('tagape:inventory', { detail: JSON.stringify({ lib: libUrl(), rules, dataElements }).slice(0, 4000000) }));
    } catch { /* inventory is best effort */ }
    return true;
  };
  const stored = () => { try { return !!localStorage.getItem(MARK); } catch { return false; } };
  const apply = (on) => {
    const s = window._satellite;
    if (typeof s?.setDebug !== 'function') return false;
    try { s.setDebug(on); } catch { return true; }
    return true;
  };
  document.addEventListener('tagape:cmd', (ev) => {
    let on;
    try { on = !!JSON.parse(ev.detail).debug; } catch { return; }
    clearInterval(poll);
    capture = on;
    if (on) {
      patch();
      try { localStorage.setItem(MARK, '1'); } catch { /* storage blocked */ }
      // The Launch library may load after this script; keep trying for a while.
      let tries = 0;
      let inv = 0;
      const invPoll = setInterval(() => { if (inventory() || ++inv > 40) clearInterval(invPoll); }, 500);
      if (!apply(true)) poll = setInterval(() => { if (apply(true) || ++tries > 40) clearInterval(poll); }, 500);
    } else if (stored()) {
      try { localStorage.removeItem(MARK); } catch { /* storage blocked */ }
      let tries = 0;
      if (!apply(false)) poll = setInterval(() => { if (apply(false) || ++tries > 40) clearInterval(poll); }, 500);
    }
  });
})();
