// Discord payloads: shapes, discord.js builders' validation, and channel.send() against a local Discord REST API.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { ActionRowBuilder, ButtonBuilder, Client, EmbedBuilder } from 'discord.js';
import { EMBED_COLOR, PayGateDiscord, QR_FILE, discordMessage, discordStatus } from '../dist/esm/index.js';
import { CALLBACK, FakeApi, SECRET, testClient } from './helpers.mjs';

const pay = new PayGateDiscord({ apiDomain: 'api.example8585859.com', callbackUrl: CALLBACK, secret: SECRET, wallets: { card: '0xCard', btc: 'bc1qmine', evm: '0xEvm' }, paygate: testClient(new FakeApi()) });

// A stand-in for discord.com/api that records what discord.js sends.
const requests = [];
let server;
let api;
before(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, type: req.headers['content-type'] ?? '', body: Buffer.concat(chunks) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: String(requests.length), channel_id: '42', content: '', embeds: [], attachments: [], components: [], author: { id: '1', username: 'bot', discriminator: '0', avatar: null }, timestamp: new Date().toISOString(), type: 0 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

test('card message: embed and a link button', async () => {
  const payment = await pay.createCardPayment({ amount: '9.99', email: 'a@example8585859.com' });
  const message = pay.message(payment);
  assert.deepEqual(message.embeds, [{ title: 'Pay 9.99 USD by card', description: 'Visa, Mastercard, Apple Pay, Google Pay and more.', color: EMBED_COLOR, footer: { text: `Payment ${payment.id}` } }]);
  assert.deepEqual(message.components, [{ type: 1, components: [{ type: 2, style: 5, label: '💳 Pay 9.99 USD', url: payment.url }] }]);
  assert.equal(message.files, undefined);
  assert.equal(discordMessage(payment, { button: 'Buy', title: 'VIP', color: 1 }).components[0].components[0].label, 'Buy');
  // discord.js builders accept and validate the JSON.
  assert.equal(EmbedBuilder.from(message.embeds[0]).toJSON().title, 'Pay 9.99 USD by card');
  const row = new ActionRowBuilder(message.components[0]).toJSON();
  assert.equal(row.components[0].url, payment.url);
  assert.equal(ButtonBuilder.from(message.components[0].components[0]).toJSON().style, 5);
});

test('coin message: amount, address and the QR code as an attachment', async () => {
  const payment = await pay.createCoinPayment({ coin: 'btc', amount: '50' });
  const message = pay.message(payment);
  const embed = message.embeds[0];
  assert.equal(embed.title, 'Pay 50 USD in Bitcoin');
  assert.deepEqual(embed.fields.map((f) => f.value), ['```\n0.00100000 BTC\n```', '```\nbc1qdeposit\n```']);
  assert.deepEqual(embed.image, { url: `attachment://${QR_FILE}` });
  assert.equal(message.files[0].name, QR_FILE);
  assert.ok(message.files[0].attachment.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  assert.deepEqual(message.components, []);
  EmbedBuilder.from(embed).toJSON();
});

test('status embed', async () => {
  const payment = await pay.createHostedPayment({ amount: '5' });
  assert.equal(pay.status(payment).embeds[0].description, '🕓 Waiting for payment');
  assert.equal(discordStatus({ ...payment, status: 'paid' }).embeds[0].color, 0x16a34a);
});

test('discord.js sends the payloads: channel.send() against the REST API', async () => {
  const card = await pay.createCardPayment({ amount: '9.99', email: 'a@example8585859.com' });
  const coin = await pay.createCoinPayment({ coin: 'btc', amount: '50' });
  const client = new Client({ intents: [], rest: { api } });
  client.rest.setToken('test-token');
  const channel = client.channels._add({ id: '42', type: 1, recipients: [] });
  requests.length = 0;
  await channel.send(pay.message(card));
  await channel.send(pay.message(coin));
  client.destroy();

  assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), ['POST /api/v10/channels/42/messages', 'POST /api/v10/channels/42/messages']);
  const text = JSON.parse(requests[0].body);
  assert.equal(text.components[0].components[0].url, card.url);
  assert.equal(text.embeds[0].title, 'Pay 9.99 USD by card');
  assert.match(requests[1].type, /^multipart\/form-data/);
  const multipart = requests[1].body.toString('latin1');
  assert.match(multipart, /filename="paygate-qr\.png"/);
  assert.ok(multipart.includes('\x89PNG'));
  const json = JSON.parse(/name="payload_json"[^]*?\r\n\r\n(\{[^]*?\})\r\n--/.exec(multipart)[1]);
  assert.equal(json.embeds[0].image.url, 'attachment://paygate-qr.png');
  assert.equal(String(json.attachments[0].id), '0');
});
