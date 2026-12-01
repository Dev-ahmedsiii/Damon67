import express from 'express';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import events from 'events';
import code from './pair.js';

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __path = dirname(__filename);
const PORT = process.env.PORT || 3877;

events.EventEmitter.defaultMaxListeners = 500;

function resolveViewFile(baseName) {
  const exactPath = join(__path, baseName);
  if (fs.existsSync(exactPath)) return exactPath;
  const txtPath = join(__path, `${baseName}.txt`);
  if (fs.existsSync(txtPath)) return txtPath;
  return exactPath;
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Static PWA files
app.get('/manifest.json', (req, res) => {
  res.type('application/manifest+json');
  res.sendFile(resolveViewFile('manifest.json'));
});

app.get('/service-worker.js', (req, res) => {
  res.type('application/javascript');
  res.sendFile(resolveViewFile('service-worker.js'));
});

// Pairing API route first
app.use('/code', code);

app.get('/pair', (req, res) => {
  res.sendFile(resolveViewFile('pair.html'));
});

app.get('/', (req, res) => {
  res.sendFile(resolveViewFile('main.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

const keepAliveUrl = process.env.RENDER_EXTERNAL_URL || process.env.KEEP_ALIVE_URL;
if (keepAliveUrl) {
  setInterval(() => {
    fetch(keepAliveUrl)
      .then(() => console.log('✅ Self ping successful'))
      .catch(err => console.error('❌ Self ping failed:', err.message));
  }, 13 * 60 * 1000);
}

export default app;
