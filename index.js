'use strict';
// Compatibility entry point: many Node hosts default to `node index.js`
// when no startup file is configured, instead of honoring package.json
// "main"/"start" (server.js). Without this file those hosts fail with
// "Cannot find module .../index.js". This shim contains no application
// logic; it only loads the real entry point (the vault bootstrap in
// server.js, which decrypts and runs the app with zero operator action).
require('./server.js');
