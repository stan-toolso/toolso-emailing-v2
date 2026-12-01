'use strict';
// node --test deploy/sib-dispatcher/
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { uidsOfEvent, dispatch, makeInstanceExists, makeForward, createServer } = require('./server');

const recorder = (statusByUid = {}) => {
  const calls = [];
  return {
    calls,
    instanceExists: (uid) => ['money', 'bonpret', 'club_jeux'].includes(uid),
    forward: async (uid, raw) => {
      calls.push({ uid, raw });
      const s = statusByUid[uid] ?? 200;
      if (s === 'down') throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      return { status: s };
    }
  };
};

test('étiquettes tls_<uid> lues dans tags et tag', () => {
  assert.deepStrictEqual(uidsOfEvent({ tags: ['tls_money', 'toolso', 'schedule_3'] }), ['money']);
  assert.deepStrictEqual(uidsOfEvent({ tag: 'tls_bonpret' }), ['bonpret']);
  assert.deepStrictEqual(uidsOfEvent({ tag: ['tls_club_jeux'], tags: ['tls_club_jeux'] }), ['club_jeux']);
  assert.deepStrictEqual(uidsOfEvent({ tags: ['tls_123renovation', 'toolso'] }), ['123renovation']);
  assert.deepStrictEqual(uidsOfEvent({ tags: ['uid_42', 'product_money'] }), []);
  assert.deepStrictEqual(uidsOfEvent({ event: 'delivered' }), []);
  assert.deepStrictEqual(uidsOfEvent({ tags: ['tls_../etc', 'tls_A', 'tls_x'] }), []);
  assert.deepStrictEqual(uidsOfEvent(null), []);
});

test('événement d’une base du serveur : transmis tel quel', async () => {
  const deps = recorder();
  const raw = '{"event":"delivered","email":"a@b.fr","tags":["tls_money","toolso"]}';
  const out = await dispatch(raw, deps);
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(deps.calls, [{ uid: 'money', raw }]);
});

test('événement media, sans étiquette ou d’une base d’un autre serveur : ignoré (200)', async () => {
  const deps = recorder();
  for (const raw of ['{"event":"delivered","tags":["uid_12","product_money"]}', '{"event":"contact_updated"}', '{"event":"opened","tag":"tls_ailleurs"}']) {
    const out = await dispatch(raw, deps);
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.ignored, 1);
  }
  assert.strictEqual(deps.calls.length, 0);
});

test('instance injoignable ou en erreur : 502 (Brevo réessaie)', async () => {
  assert.strictEqual((await dispatch('{"event":"click","tags":["tls_money"]}', recorder({ money: 'down' }))).status, 502);
  assert.strictEqual((await dispatch('{"event":"click","tags":["tls_money"]}', recorder({ money: 500 }))).status, 502);
});

test('JSON invalide : 400', async () => {
  assert.strictEqual((await dispatch('pas du json', recorder())).status, 400);
});

test('lot (tableau) : chaque événement transmis seul à sa base', async () => {
  const deps = recorder();
  const events = [
    { event: 'delivered', tags: ['tls_money'] },
    { event: 'opened', tags: ['uid_1'] },
    { event: 'hard_bounce', tag: 'tls_bonpret' }
  ];
  const out = await dispatch(JSON.stringify(events), deps);
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.ignored, 1);
  assert.deepStrictEqual(
    deps.calls.map((c) => [c.uid, JSON.parse(c.raw)]),
    [
      ['money', events[0]],
      ['bonpret', events[2]]
    ]
  );
});

test('présence d’une base : fragment nginx conf.d/instances/<uid>.conf', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sib-'));
  fs.writeFileSync(path.join(dir, 'money.conf'), '');
  const exists = makeInstanceExists(dir, 0);
  assert.strictEqual(exists('money'), true);
  assert.strictEqual(exists('bonpret'), false);
  fs.writeFileSync(path.join(dir, 'bonpret.conf'), '');
  assert.strictEqual(exists('bonpret'), true);
  fs.rmSync(dir, { recursive: true });
});

test('serveur HTTP : /webhooks/sib, /health, 404', async () => {
  const deps = recorder();
  const server = createServer(deps);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await fetch(`${base}/webhooks/sib`, { method: 'POST', body: '{"event":"delivered","tags":["tls_bonpret"]}' });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(deps.calls[0].uid, 'bonpret');
    assert.strictEqual((await fetch(`${base}/health`)).status, 200);
    assert.strictEqual((await fetch(`${base}/autre`, { method: 'POST', body: '{}' })).status, 404);
    assert.strictEqual(server.stats.forwarded.bonpret, 1);
  } finally {
    server.close();
  }
});

test('transmission réelle vers une api (fetch)', async () => {
  let got;
  const api = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got = { url: req.url, type: req.headers['content-type'], body: b };
      res.end('OK');
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const { port } = api.address();
  const forward = makeForward(`http://127.0.0.1:${port}/webhooks/sib?uid={uid}`, 5000);
  try {
    const out = await dispatch('{"event":"spam","tags":["tls_money"]}', { instanceExists: () => true, forward });
    assert.strictEqual(out.status, 200);
    assert.deepStrictEqual(got, { url: '/webhooks/sib?uid=money', type: 'application/json', body: '{"event":"spam","tags":["tls_money"]}' });
  } finally {
    api.close();
  }
});
