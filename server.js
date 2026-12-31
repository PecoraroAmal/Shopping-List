'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchPreview } = require('./preview');

const MAX_ITEMS = 500;
const MAX_DEVICE = 30;
const TEXT_LIMITS = { name: 200, note: 2000, link: 2000, image: 2000, person: 40, review: 4000 };
const URL_FIELDS = ['link', 'image'];
const RATING_FIELDS = ['rating', 'reviewRating'];
const BOOL_FIELDS = ['forOther', 'bought', 'inCart'];

// ---------- Archivio ----------

// Un file illeggibile ferma l'avvio: partire con la lista vuota lo sovrascriverebbe
function loadItems(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('archivio non valido: ' + file);
  return parsed;
}

function saveItems(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
  fs.renameSync(tmp, file); // scrittura atomica
}

// ---------- Validazione ----------

class BadRequest extends Error {}

function isHttpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

// Restituisce solo i campi conosciuti presenti nella richiesta, già controllati
function readFields(body) {
  const fields = {};
  for (const [key, max] of Object.entries(TEXT_LIMITS)) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string') throw new BadRequest(`Campo non valido: ${key}`);
    const value = body[key].trim();
    if (value.length > max) throw new BadRequest(`Testo troppo lungo: ${key} (massimo ${max} caratteri)`);
    if (value && URL_FIELDS.includes(key) && !isHttpUrl(value)) {
      throw new BadRequest('Il link deve iniziare con http:// o https://');
    }
    fields[key] = value;
  }
  for (const key of RATING_FIELDS) {
    if (body[key] === undefined) continue;
    if (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > 5) {
      throw new BadRequest(`Voto non valido: ${key}`);
    }
    fields[key] = body[key];
  }
  if (body.price !== undefined) {
    if (typeof body.price !== 'number' || !(body.price >= 0 && body.price <= 1e6)) {
      throw new BadRequest('Prezzo non valido');
    }
    fields.price = Math.round(body.price * 100) / 100;
  }
  for (const key of BOOL_FIELDS) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') throw new BadRequest(`Campo non valido: ${key}`);
    fields[key] = body[key];
  }
  if (fields.name === '') throw new BadRequest('Il nome è vuoto');
  return fields;
}

// ---------- App ----------

function createApp({ token, dataFile }) {
  if (!token || token.length < 16) throw new Error('il token deve avere almeno 16 caratteri');

  let items = loadItems(dataFile);
  const tokenHash = crypto.createHash('sha256').update(token).digest();

  // Salva su disco prima di aggiornare la memoria: se la scrittura fallisce restano allineate
  function commit(next) {
    saveItems(dataFile, next);
    items = next;
  }

  const api = express.Router();

  api.use((req, res, next) => {
    const header = req.get('authorization') || '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    const hash = crypto.createHash('sha256').update(given).digest();
    if (!crypto.timingSafeEqual(hash, tokenHash)) {
      return res.status(401).json({ error: 'Token non valido' });
    }
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '32kb' }));

  api.get('/items', (req, res) => {
    res.json({ items });
  });

  api.post('/items', async (req, res, next) => {
    try {
      const fields = readFields(req.body || {});
      const device = typeof req.body?.device === 'string' ? req.body.device.trim() : '';
      if (!fields.name) throw new BadRequest('Il nome è vuoto');
      if (!device) throw new BadRequest('Dispositivo mancante');

      const found = fields.link ? await fetchPreview(fields.link) : null;
      // Controllo dopo l'attesa, così due richieste insieme non superano il limite
      if (items.length >= MAX_ITEMS) {
        return res.status(409).json({ error: `Lista piena (${MAX_ITEMS} voci): elimina qualcosa` });
      }

      const now = new Date().toISOString();
      const item = {
        id: crypto.randomUUID(),
        name: '', note: '', link: '', image: '', person: '', review: '',
        rating: 0, reviewRating: 0, forOther: false, bought: false, inCart: false,
        ...fields,
        preview: found?.image || '',
        price: fields.price || found?.price || 0,
        device: device.slice(0, MAX_DEVICE),
        created_at: now,
        bought_at: fields.bought ? now : null,
      };
      if (item.bought) item.inCart = false;
      commit([item, ...items]);
      res.status(201).json(item);
    } catch (err) {
      next(err);
    }
  });

  api.patch('/items/:id', async (req, res, next) => {
    try {
      const fields = readFields(req.body || {});
      const notFound = () => res.status(404).json({ error: 'Voce non trovata' });
      const current = items.find((i) => i.id === req.params.id);
      if (!current) return notFound();

      // Il link si rilegge se è cambiato, o se mancano ancora foto o prezzo
      const newLink = fields.link !== undefined && fields.link !== current.link;
      let found;
      if (fields.link !== undefined && (newLink || !current.preview || !(fields.price || current.price))) {
        found = fields.link ? await fetchPreview(fields.link) : { image: '', price: 0 };
      }

      // Durante l'attesa la voce può essere cambiata o sparita
      const latest = items.find((i) => i.id === req.params.id);
      if (!latest) return notFound();
      const item = { ...latest, ...fields };
      if (found) {
        // A link invariato una lettura fallita non cancella ciò che c'era già
        item.preview = found.image || (newLink ? '' : latest.preview);
        // Un prezzo scritto a mano vince; con un link nuovo quello vecchio si sostituisce
        const typed = fields.price && fields.price !== latest.price;
        if (!typed && (newLink || !item.price)) item.price = found.price;
      }
      if (item.bought !== latest.bought) item.bought_at = item.bought ? new Date().toISOString() : null;
      if (item.bought) item.inCart = false; // ciò che è comprato non conta più nella spesa

      commit(items.map((i) => (i.id === item.id ? item : i)));
      res.json(item);
    } catch (err) {
      next(err);
    }
  });

  api.delete('/items/:id', (req, res) => {
    const next = items.filter((item) => item.id !== req.params.id);
    if (next.length === items.length) return res.status(404).json({ error: 'Voce non trovata' });
    commit(next);
    res.status(204).end();
  });

  const app = express();
  app.disable('x-powered-by');
  app.use('/api', api);
  app.use(express.static(path.join(__dirname, 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof BadRequest) return res.status(400).json({ error: err.message });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Testo troppo lungo' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Richiesta non valida' });
    console.error(err);
    res.status(500).json({ error: 'Errore del server' });
  });

  return app;
}

const PORT = Number(process.env.PORT) || 3220;
const HOST = process.env.HOST || '127.0.0.1';
const dataFile = process.env.DATA_FILE || path.join(__dirname, 'data', 'items.json');
let app;
try {
  app = createApp({ token: process.env.SHOPPING_TOKEN, dataFile });
} catch (err) {
  console.error('Avvio non riuscito (controlla SHOPPING_TOKEN e il file dati):', err.message);
  process.exit(1);
}
app.listen(PORT, HOST, () => {
  console.log(`Shopping-List in ascolto su http://${HOST}:${PORT}`);
});
