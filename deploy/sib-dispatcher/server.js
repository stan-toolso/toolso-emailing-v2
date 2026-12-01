'use strict';
/**
 * Répartiteur des webhooks Brevo d'un serveur qui héberge des bases (rôles all et data).
 *
 * Un compte Brevo sert souvent plusieurs bases (instances v2 et toolso-media) et chaque webhook du compte reçoit
 * tous ses événements. Au lieu d'un webhook par instance (trafic × nombre de bases), le compte a un seul webhook
 * par serveur, `https://<PUBLIC_HOST>/webhooks/sib` (nginx → ce service), qui lit l'étiquette `tls_<uid>` posée à
 * l'envoi (SendinblueRouter) et transmet l'événement tel quel à `http://api_<uid>:4001/webhooks/sib`.
 *
 * - Événement sans étiquette `tls_<uid>` (media : `uid_…`, `product_…` ; événements de contact) : ignoré, 200.
 * - Étiquette d'une base absente de ce serveur (autre serveur du parc) : ignoré, 200. Une base est présente quand son
 *   fragment nginx `conf.d/instances/<uid>.conf` existe (monté en lecture seule dans INSTANCES_DIR, sans secret).
 * - Base présente mais api injoignable ou en erreur : 502, pour que Brevo réessaie plus tard.
 * - Corps en lot (tableau, option « batched » de Brevo) : chaque événement est transmis seul à sa base.
 *
 * Sans dépendance (Node 22) : `node server.js`. Variables : PORT (4100), INSTANCES_DIR (/instances),
 * UPSTREAM_TEMPLATE (http://api_{uid}:4001/webhooks/sib), UPSTREAM_TIMEOUT_MS (30000), STATS_INTERVAL_S (3600).
 * Tests : `node --test deploy/sib-dispatcher/`.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const UID_RE = /^[a-z0-9][a-z0-9_]{1,30}$/; // même règle que UID_PATTERN (deploy/bin/lib.sh)
const MAX_BODY = 10 * 1024 * 1024;

/** uid des bases v2 désignées par les étiquettes d'un événement (`tags` tableau, `tag` chaîne ou tableau). */
const uidsOfEvent = (event) => {
  if (!event || typeof event !== 'object') return [];
  const tags = [].concat(event.tags ?? [], event.tag ?? []).filter((t) => typeof t === 'string');
  const uids = new Set();
  for (const tag of tags) {
    if (tag.startsWith('tls_') && UID_RE.test(tag.slice(4))) uids.add(tag.slice(4));
  }
  return [...uids];
};

/**
 * Répartit un corps de webhook. Renvoie { status, body, forwarded: [uid…], ignored: n }.
 * deps.instanceExists(uid) → bool ; deps.forward(uid, rawJson) → Promise<{ status }> (rejette si injoignable).
 */
const dispatch = async (rawBody, deps) => {
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: 'Invalid JSON', forwarded: [], ignored: 0 };
  }
  const batched = Array.isArray(parsed);
  const events = batched ? parsed : [parsed];
  const jobs = [];
  let ignored = 0;
  for (const event of events) {
    const uids = uidsOfEvent(event).filter((uid) => deps.instanceExists(uid));
    if (uids.length === 0) {
      ignored++;
      continue;
    }
    const raw = batched ? JSON.stringify(event) : rawBody;
    for (const uid of uids) jobs.push({ uid, raw });
  }
  const results = await Promise.all(
    jobs.map(({ uid, raw }) =>
      deps.forward(uid, raw).then(
        (res) => ({ uid, ok: res.status >= 200 && res.status < 300, detail: `HTTP ${res.status}` }),
        (err) => ({ uid, ok: false, detail: err.code || err.message })
      )
    )
  );
  const failed = results.filter((r) => !r.ok);
  return {
    status: failed.length ? 502 : 200,
    body: failed.length ? 'Upstream error' : 'OK',
    forwarded: results.filter((r) => r.ok).map((r) => r.uid),
    failed,
    ignored
  };
};

const makeInstanceExists = (dir, ttlMs = 10000) => {
  const cache = new Map();
  return (uid) => {
    const hit = cache.get(uid);
    const now = Date.now();
    if (hit && now - hit.at < ttlMs) return hit.exists;
    const exists = fs.existsSync(path.join(dir, `${uid}.conf`));
    cache.set(uid, { exists, at: now });
    return exists;
  };
};

const makeForward = (template, timeoutMs) => async (uid, raw) => {
  const res = await fetch(template.replace('{uid}', uid), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw,
    signal: AbortSignal.timeout(timeoutMs)
  });
  await res.arrayBuffer();
  return { status: res.status };
};

const log = (level, msg) => console.log(`${new Date().toISOString()} ${level} sib-dispatcher ${msg}`);

const createServer = (deps) => {
  const stats = { received: 0, ignored: 0, errors: 0, forwarded: {} };
  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('OK');
      return;
    }
    if (req.method !== 'POST' || !['/webhooks/sib', '/sib'].includes(url)) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) tooLarge = true;
      else chunks.push(c);
    });
    req.on('end', async () => {
      if (tooLarge) {
        res.writeHead(413, { 'content-type': 'text/plain' }).end('Payload too large');
        return;
      }
      stats.received++;
      let out;
      try {
        out = await dispatch(Buffer.concat(chunks).toString('utf8'), deps);
      } catch (err) {
        out = { status: 500, body: 'Error', forwarded: [], failed: [{ uid: '?', detail: err.message }], ignored: 0 };
      }
      stats.ignored += out.ignored;
      for (const uid of out.forwarded) stats.forwarded[uid] = (stats.forwarded[uid] || 0) + 1;
      if (out.status !== 200) {
        stats.errors++;
        log('WARN', `réponse ${out.status} : ${(out.failed || []).map((f) => `${f.uid} ${f.detail}`).join(', ') || out.body}`);
      }
      res.writeHead(out.status, { 'content-type': 'text/plain' }).end(out.body);
    });
    req.on('error', () => res.destroy());
  });
  server.stats = stats;
  return server;
};

if (require.main === module) {
  const port = Number(process.env.PORT || 4100);
  const deps = {
    instanceExists: makeInstanceExists(process.env.INSTANCES_DIR || '/instances'),
    forward: makeForward(process.env.UPSTREAM_TEMPLATE || 'http://api_{uid}:4001/webhooks/sib', Number(process.env.UPSTREAM_TIMEOUT_MS || 30000))
  };
  const server = createServer(deps);
  server.keepAliveTimeout = 65000;
  server.listen(port, () => log('INFO', `écoute sur le port ${port}`));
  const every = Number(process.env.STATS_INTERVAL_S || 3600) * 1000;
  const timer = setInterval(() => {
    const s = server.stats;
    log('INFO', `stats : reçus ${s.received}, ignorés ${s.ignored}, erreurs ${s.errors}, transmis ${JSON.stringify(s.forwarded)}`);
    Object.assign(s, { received: 0, ignored: 0, errors: 0, forwarded: {} });
  }, every);
  timer.unref();
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { uidsOfEvent, dispatch, makeInstanceExists, makeForward, createServer };
