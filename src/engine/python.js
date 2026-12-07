'use strict';
// Finds the Python that runs the streaming engine. In order:
//   1. TL_PYTHON                       an explicit choice
//   2. runtime/python/python.exe       shipped inside the Windows installer
//   3. engine/venv                     created by `npm run setup`
//   4. ~/.leechio/venv              `npm run setup` falls back to this when the project sits in a folder
//                                      so deep that libtorrent's DLL path exceeds Windows' 260 characters
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT } = require('../config');

const BUNDLED = path.join(ROOT, 'runtime', 'python', 'python.exe');
const VENVS = [path.join(ROOT, 'engine', 'venv'), path.join(os.homedir(), '.leechio', 'venv')];

const pythonIn = (venv) => path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

/** Path of the engine's Python, or null if none is set up. */
function enginePython() {
  if (process.env.TL_PYTHON) return fs.existsSync(process.env.TL_PYTHON) ? process.env.TL_PYTHON : null;
  if (fs.existsSync(BUNDLED)) return BUNDLED;
  for (const venv of VENVS) if (fs.existsSync(pythonIn(venv))) return pythonIn(venv);
  return null;
}

module.exports = { enginePython, pythonIn, VENVS };
