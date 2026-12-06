const express = require('express');

// Starts an express app on a random port; returns { url, close }.
async function startApp(setup) {
  const app = express();
  app.use(express.json());
  setup(app);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

module.exports = { startApp };
