'use strict';
// Entry point: opens the settings store, starts the HTTP server and the streaming engine.
const { PORT, HOST, DATA_DIR } = require('./config');
const { openStore } = require('./store');
const { createServer } = require('./server');
const engine = require('./engine/client');

const server = createServer({ store: openStore(DATA_DIR) });

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Is the addon already running? Set PORT to use another one.`);
  else console.error(err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Leechio is running. Open http://127.0.0.1:${PORT}/configure`);
  engine.start();
});
