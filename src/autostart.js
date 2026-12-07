'use strict';
// Optional "start with my computer", off unless the user switches it on in the settings page.
// Uses each system's own per-user startup mechanism, so no administrator rights are needed, and removes
// it again the same way.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT, PORT } = require('./config');

const NAME = 'Leechio';
const ENTRY = path.join(ROOT, 'src', 'index.js');

/** Environment the autostarted server needs to behave like the current one. */
function environment() {
  const env = { PORT: String(PORT) };
  for (const key of ['TL_PYTHON', 'TL_DATA_DIR']) if (process.env[key]) env[key] = process.env[key];
  return env;
}

const targets = {
  win32: {
    file: () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${NAME}.vbs`),
    // Window style 0 runs the command hidden, so no console window stays open.
    body() {
      const vars = Object.entries(environment()).map(([k, v]) => `set ${k}=${v}`).join(' && ');
      const command = `cd /d "${ROOT}" && ${vars} && "${process.execPath}" "${ENTRY}"`;
      return `CreateObject("Wscript.Shell").Run "cmd /c ${command.replace(/"/g, '""')}", 0, False\r\n`;
    },
  },
  darwin: {
    file: () => path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.leechio.addon.plist'),
    body: () => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.leechio.addon</string>
<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${ENTRY}</string></array>
<key>WorkingDirectory</key><string>${ROOT}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(environment()).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/>
</dict></plist>
`,
  },
  linux: {
    file: () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'leechio.desktop'),
    body: () => `[Desktop Entry]
Type=Application
Name=${NAME}
Exec=env ${Object.entries(environment()).map(([k, v]) => `${k}="${v}"`).join(' ')} "${process.execPath}" "${ENTRY}"
Path=${ROOT}
Terminal=false
`,
  },
};

const target = () => targets[process.platform];

const supported = () => !!target();
const enabled = () => !!target() && fs.existsSync(target().file());

/** Turns auto-start on or off and returns the new state. */
function set(on) {
  const t = target();
  if (!t) throw new Error('Auto-start is not supported on this system.');
  const file = t.file();
  if (on) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, t.body());
  } else if (fs.existsSync(file)) {
    fs.unlinkSync(file);
  }
  return enabled();
}

module.exports = { supported, enabled, set, platform: process.platform };
