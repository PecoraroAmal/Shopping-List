'use strict';

// Ricava dalla pagina del link l'immagine del prodotto e, per Amazon, la descrizione.
// Il link lo sceglie l'utente, quindi il server non deve mai collegarsi a indirizzi interni.

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const TIMEOUT_MS = 6000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const MAX_DESCRIPTION = 2000;

const privateV4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateV4.addSubnet(address, prefix, 'ipv4');

// Per IPv6 si accettano solo gli indirizzi globali, esclusi quelli che incapsulano IPv4
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const tunnelV6 = new net.BlockList();
tunnelV6.addSubnet('2001::', 32, 'ipv6');
tunnelV6.addSubnet('2002::', 16, 'ipv6');

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !privateV4.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !tunnelV6.check(address, 'ipv6');
  return false;
}

// Controllo fatto al momento della connessione: un DNS che cambia risposta non lo aggira
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error('indirizzo non pubblico'));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

// Solo http(s) sulle porte standard, senza credenziali e senza IP interni
function checkUrl(url) {
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocollo non ammesso');
  if (url.port || url.username || url.password) throw new Error('indirizzo non ammesso');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new Error('indirizzo non pubblico');
}

function get(url, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(url, {
      lookup: publicLookup,
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; LinkPreview/1.0)',
        Accept: 'text/html',
        'Accept-Encoding': 'gzip, br',
        'Accept-Language': 'it,en;q=0.8',
      },
    }, resolve);
    req.on('error', reject);
  });
}

// Legge al massimo MAX_BYTES della pagina (i metadati stanno all'inizio)
async function readText(res) {
  const encoding = res.headers['content-encoding'];
  let stream = res;
  if (encoding === 'gzip') stream = res.pipe(zlib.createGunzip());
  if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
  if (stream !== res) res.on('error', (err) => stream.destroy(err));

  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Legge gli attributi di un tag HTML
function attributes(tag) {
  const attrs = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  return attrs;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '' };

function decodeEntities(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
    const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n <= 0x10ffff ? String.fromCodePoint(n) : whole;
  });
}

// I punti "Informazioni su questo articolo" di Amazon, uno per riga, come testo semplice
function findDescription(html) {
  const start = html.indexOf('id="feature-bullets"');
  if (start < 0) return '';
  const end = html.indexOf('</ul>', start);
  if (end < 0) return '';
  return [...html.slice(start, end).matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((m) => decodeEntities(m[1].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((line) => '• ' + line)
    .join('\n')
    .slice(0, MAX_DESCRIPTION);
}

// Estrae og:image, twitter:image o la foto principale di Amazon come indirizzo assoluto http(s)
function findImage(html, baseUrl) {
  const found = {};
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
    const attrs = attributes(tag);
    const key = (attrs.property || attrs.name || '').toLowerCase();
    if (attrs.content) found[key] ??= attrs.content;
  }
  // Amazon non ha og:image: la foto sta nel tag con id "landingImage"
  const main = attributes(html.match(/<img\s[^>]*id="(?:landingImage|imgBlkFront)"[^>]*>/i)?.[0]
    || html.match(/<img\s[^>]*data-old-hires="http[^>]*>/i)?.[0] || '');
  const raw = found['og:image:secure_url'] || found['og:image'] || found['twitter:image']
    || main['data-old-hires'] || main.src;
  if (!raw) return '';
  try {
    const url = new URL(raw.replace(/&amp;/g, '&'), baseUrl);
    return ['http:', 'https:'].includes(url.protocol) && url.href.length <= 2000 ? url.href : '';
  } catch {
    return '';
  }
}

// Restituisce { image, description }; i campi restano vuoti se il sito non li concede
async function fetchPreview(link) {
  const nothing = { image: '', description: '' };
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let url = new URL(link);
    for (let i = 0; i <= MAX_REDIRECTS; i += 1) {
      checkUrl(url);
      const res = await get(url, signal);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        url = new URL(res.headers.location, url);
        continue;
      }
      if (res.statusCode !== 200 || !String(res.headers['content-type']).includes('text/html')) {
        res.destroy();
        return nothing;
      }
      const html = await readText(res);
      res.destroy();
      return { image: findImage(html, url), description: findDescription(html) };
    }
    return nothing;
  } catch (err) {
    console.warn('Anteprima non disponibile:', err.message);
    return nothing;
  }
}

module.exports = { fetchPreview };
