'use strict';
// One-time setup of the streaming engine: a Python virtual environment with libtorrent.
//
//   npm run setup
//
// libtorrent only ships prebuilt packages for some Python versions, so this tries the installed
// Pythons from most to least likely to have one, and keeps the first that can import libtorrent.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { enginePython, pythonIn, VENVS } = require('../src/engine/python');

// The "py" launcher does not always know about an installed Python, so the usual install folders are tried too.
const installed = (v) => [path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', `Python${v}`, 'python.exe')];

const CANDIDATES = process.platform === 'win32'
  ? [['py', '-3.12'], installed(312), ['py', '-3.13'], installed(313), ['py', '-3.11'], installed(311),
    ['py', '-3.10'], installed(310), ['python'], ['python3']]
  : [['python3.12'], ['python3.13'], ['python3.11'], ['python3.10'], ['python3'], ['python']];

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
const importLibtorrent = (python) => run(python, ['-c', 'import libtorrent; print(libtorrent.__version__)']);

const existing = enginePython();
if (existing && importLibtorrent(existing).status === 0) {
  console.log('The streaming engine is already set up. Nothing to do.');
  process.exit(0);
}

for (const [cmd, ...args] of CANDIDATES) {
  const version = run(cmd, [...args, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])']);
  if (version.status !== 0) continue; // not installed
  console.log(`Trying ${[cmd, ...args].join(' ')} (Python ${version.stdout.trim()})...`);

  // The project folder first. On Windows a very deep folder breaks libtorrent's DLL path, so fall back to the home folder.
  for (const venv of VENVS) {
    fs.rmSync(venv, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(venv), { recursive: true });
    if (run(cmd, [...args, '-m', 'venv', venv], { stdio: 'inherit' }).status !== 0) continue;

    const python = pythonIn(venv);
    const pip = run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', 'libtorrent'], { stdio: 'inherit' });
    const check = pip.status === 0 ? importLibtorrent(python) : null;
    if (check && check.status === 0) {
      console.log(`\nDone. libtorrent ${check.stdout.trim()} installed in ${venv}\nStart the addon with: npm start`);
      process.exit(0);
    }
    if (check) console.log(`  libtorrent installed but would not load from ${venv}${/too long/.test(check.stderr) ? ' (path too long)' : ''}`);
    fs.rmSync(venv, { recursive: true, force: true });
  }
  console.log('  this Python did not work, trying the next one');
}

console.error(`
Could not set up the streaming engine.
It needs Python 3.10-3.13 with the "libtorrent" package (newer Python versions often have no libtorrent build yet).
Install Python 3.12 from https://www.python.org/downloads/ and run "npm run setup" again.`);
process.exit(1);
