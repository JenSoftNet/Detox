// The Detox config of the m1max farm server.
// Its launcher starts: detox server -C /Users/agent/farm/detox.config.js ...
// m1pro.token beside the installed file holds the token of the m1pro server.
const { readFileSync } = require('node:fs');
const path = require('node:path');

module.exports = {
  server: {
    nodes: [
      {
        name: 'm1pro',
        url: 'ws://100.77.149.103:8765',
        token: readFileSync(path.join(__dirname, 'm1pro.token'), 'utf8').trim(),
      },
    ],
  },
};
