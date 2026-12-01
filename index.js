import express from 'express';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __path = dirname(__filename);
const PORT = process.env.PORT || 3877;

import code from './pair.js';

import events from 'events';
events.EventEmitter.defaultMaxListeners = 500;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__path));

app.use('/code', code);

function sendHtmlFile(res, fileName) {
  const candidates = [
    join(__path, fileName),
    join(__path, fileName + '.txt'),
    join(process.cwd(), fileName),
    join(process.cwd(), fileName + '.txt'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) {
    return res.sendFile(found);
  }
  return res.status(404).send(`File not found: ${fileName}`);
}

app.get('/pair', (req, res) => {
  sendHtmlFile(res, 'pair.html');
});

app.get('/', (req, res) => {
  sendHtmlFile(res, 'main.html');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://localhost:` + PORT);
});

const pingUrl = process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
setInterval(() => {
  fetch(pingUrl)
    .then(() => console.log('✅ Self ping successful'))
    .catch(err => console.error('❌ Self ping failed:', err));
}, 13 * 60 * 1000);

export default app;
