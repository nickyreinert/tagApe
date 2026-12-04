// Builds dist/firefox/: a copy of extension/ with a Firefox manifest (no sidePanel, background.scripts, sidebar_action).
// Chrome and Firefox reject each other's manifest keys, so the Chrome manifest stays in extension/.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const out = 'dist/firefox';
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync('extension', out, { recursive: true });

const m = JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
delete m.side_panel;
delete m.minimum_chrome_version;
m.permissions = m.permissions.filter((p) => p !== 'sidePanel');
m.background = { scripts: [m.background.service_worker], type: 'module' };
m.sidebar_action = {
  default_title: 'TagApe',
  default_panel: 'sidepanel.html',
  default_icon: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' },
  open_at_install: false,
};
writeFileSync(`${out}/manifest.json`, `${JSON.stringify(m, null, 2)}\n`);
console.log(`build-firefox: ${out}`);
