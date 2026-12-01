import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import events from 'events';
import code from './pair.js';

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PORT = process.env.PORT || 3877;

events.EventEmitter.defaultMaxListeners = 500;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/code', code);

app.get('/pair', (req, res) => {
  res.sendFile(join(__dirname, 'pair.html'));
});

app.get('/manifest.json', (req, res) => {
  res.sendFile(join(__dirname, 'manifest.json'));
});

app.get('/service-worker.js', (req, res) => {
  res.sendFile(join(__dirname, 'service-worker.js'));
});

app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'main.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => {
    fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {});
  }, 13 * 60 * 1000);
}

export default app;
