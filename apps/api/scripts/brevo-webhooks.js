#!/usr/bin/env node
/**
 * Webhooks du compte Brevo d'un routeur d'envoi (clé MailRouter.credentials.apiKeyV3, déchiffrée sans être affichée).
 * Un compte Brevo a au plus 40 webhooks (marketing + transactionnels) et chacun reçoit tous les événements du compte :
 * un seul webhook v2 par compte et par serveur de bases, https://<serveur>/webhooks/sib (répartiteur sib_dispatcher).
 *   node scripts/brevo-webhooks.js --router-id <id> --list
 *   … --router-id <id> --create https://<serveur>/webhooks/sib [--events delivered,softBounce,…] [--description …]
 *   … --router-id <id> --delete <id du webhook>
 * Événements par défaut : ceux que traite handleSibEvent (delivered, softBounce, hardBounce, spam, blocked, unsubscribed).
 */
require('dotenv').config();
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'WARN';
const { parseArgs } = require('util');

const DEFAULT_EVENTS = ['delivered', 'softBounce', 'hardBounce', 'spam', 'blocked', 'unsubscribed'];
const API = 'https://api.brevo.com/v3';

const usage = () => {
  console.error('Usage : node scripts/brevo-webhooks.js --router-id <id> (--list | --create <url> [--events a,b] [--description …] | --delete <webhookId>)');
  process.exit(2);
};
let values;
try {
  ({ values } = parseArgs({
    options: {
      'router-id': { type: 'string' },
      list: { type: 'boolean', default: false },
      create: { type: 'string' },
      delete: { type: 'string' },
      events: { type: 'string' },
      description: { type: 'string' }
    }
  }));
} catch (err) {
  console.error(err.message);
  usage();
}
const actions = [values.list, values.create !== undefined, values.delete !== undefined].filter(Boolean).length;
if (!/^\d+$/.test(values['router-id'] ?? '') || actions !== 1) usage();
if (values.create !== undefined && !/^https:\/\/[^/]+\/.+/.test(values.create)) {
  console.error('--create attend une URL https://…');
  process.exit(2);
}
if (values.delete !== undefined && !/^\d+$/.test(values.delete)) usage();

const brevo = async (apiKey, method, path, body) => {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'api-key': apiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Brevo ${method} ${path} : HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};

(async () => {
  const sequelizeModule = require('../src/storage/sequelize');
  try {
    const sequelize = await sequelizeModule.initWithPostgresql(2);
    const router = await sequelize.models.MailRouter.findByPk(Number(values['router-id']));
    if (!router || router.type !== 'sib' || !router.credentials) throw new Error(`Routeur Brevo ${values['router-id']} introuvable ou sans identifiants`);
    const { decryptString } = require('../src/services/SettingsService');
    const apiKey = JSON.parse(await decryptString(router.credentials)).apiKeyV3;
    if (!apiKey) throw new Error('credentials.apiKeyV3 absent');
    await sequelizeModule.close();

    if (values.list) {
      const account = await brevo(apiKey, 'GET', '/account');
      console.log(`Compte Brevo : ${account.companyName ?? '?'}`);
      let total = 0;
      for (const type of ['transactional', 'marketing']) {
        // Aucun webhook de ce type : Brevo répond 400 document_not_found.
        const { webhooks = [] } = await brevo(apiKey, 'GET', `/webhooks?type=${type}`).catch((err) => {
          if (/document_not_found/.test(err.message)) return {};
          throw err;
        });
        total += webhooks.length;
        for (const w of webhooks) console.log(`${w.id}\t${type}\t${w.url}\t${(w.events || []).join(',')}\t${w.description ?? ''}`);
      }
      console.log(`${total} webhook(s) sur 40 au plus.`);
    } else if (values.create !== undefined) {
      const events = values.events
        ? values.events
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean)
        : DEFAULT_EVENTS;
      const out = await brevo(apiKey, 'POST', '/webhooks', {
        type: 'transactional',
        url: values.create,
        events,
        description: values.description || `Toolso Emailing v2 : ${new URL(values.create).host}`
      });
      console.log(`Webhook créé : ${out.id} ${values.create} (${events.join(',')})`);
    } else {
      await brevo(apiKey, 'DELETE', `/webhooks/${values.delete}`);
      console.log(`Webhook ${values.delete} supprimé.`);
    }
    process.exit(0);
  } catch (err) {
    console.error(`Échec : ${err.message}`);
    await sequelizeModule.close().catch(() => {});
    process.exit(1);
  }
})();
