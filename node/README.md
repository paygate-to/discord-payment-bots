# PayGate.to for Discord bots (Node.js)

Take card and crypto payments in a Discord bot, with every payment forwarded instantly to your own wallet. No KYC.

- **Card**: Visa, Mastercard, Apple Pay, Google Pay and more. The bot sends a Pay button; you receive USDC on Polygon.
- **Crypto, hosted page**: the customer picks the coin (Bitcoin, Ethereum, USDT, USDC, Solana, Monero, TON, XRP…) on the payment page.
- **Crypto in Discord**: the bot sends an embed with the QR code, the exact amount and the address.
- **Paid event**: PayGate.to's signed callback is verified, the amount received is checked, and your code gets a `paid` event to deliver the goods.

Works with [discord.js](https://discord.js.org) 14, or any library, since messages are plain Discord API JSON. Node.js 18 or newer, TypeScript types included, ESM and CommonJS. Built on the [PayGate.to Node.js SDK](https://github.com/paygate-to/paygate-node).

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [The callback URL](#the-callback-url)
- [Creating payments](#creating-payments)
- [Sending payments](#sending-payments)
- [Events](#events)
- [When is a payment paid?](#when-is-a-payment-paid)
- [Storing payments](#storing-payments)
- [Options](#options)
- [Errors](#errors)
- [Example bots](#example-bots)
- [Testing](#testing)
- [Security notes](#security-notes)

## Install

```bash
npm install paygate-discord discord.js
```

## Quick start

```js
import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { JsonFileStore, PayGateDiscord } from 'paygate-discord';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const pay = new PayGateDiscord({
  apiDomain: 'api-yourshop-1a2b3c4d5e6f7a8b9c0d1e2f.paygate.to',  // your dedicated endpoint or own API domain
  checkoutDomain: 'checkout.yourshop.com',                         // your own checkout domain
  callbackUrl: 'https://bot.yourshop.com/paygate/callback',        // public URL of this bot's callback server
  secret: process.env.PAYGATE_CALLBACK_SECRET,                     // 64 random hex characters
  wallets: { card: '0xYourPolygonUsdcWallet', btc: 'bc1qYourBitcoinWallet', evm: '0xYourEvmWallet' },
  store: new JsonFileStore('./payments.json'),
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'buy') return;
  // Creating a payment takes a few API calls: acknowledge within Discord's 3 seconds first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const payment = await pay.createHostedPayment({ amount: '9.99', metadata: { userId: interaction.user.id } });
  await interaction.editReply(pay.message(payment));      // embed and "Pay 9.99 USD" link button
});

pay.on('paid', async (payment) => {
  const user = await client.users.fetch(payment.metadata.userId);
  await user.send('✅ Payment received, thank you!');
});

await pay.listen(8080);   // the callback server
await client.login(process.env.DISCORD_TOKEN);
```

`apiDomain` is your free dedicated endpoint from the [custom domain guide](https://paygate.to/white-label-api-custom-domain-guide/#dedicated-endpoint), or your own API domain. `checkoutDomain` is your own domain for the hosted payment pages (card and hosted crypto payments need it). No domain name? Use the free `workers.dev` address of a Cloudflare worker ([no-domain setup](https://paygate.to/white-label-api-custom-domain-guide/#no-domain)).

## How it works

1. `createCardPayment()`, `createHostedPayment()` or `createCoinPayment()` creates the payment with PayGate.to and saves it in the store. Its callback URL carries the payment id and a secret token.
2. You send it to the customer: an embed with a Pay button, or with the QR code and the address.
3. The customer pays. PayGate.to forwards the money to your wallet and calls your callback URL, signed with its RSA key.
4. The callback server checks the signature and the token, credits each transaction once, checks the amount and fires `paid` (or `underpaid`). Your listener delivers.

## The callback URL

PayGate.to calls `callbackUrl` when a payment arrives, so it must be reachable from the internet over HTTPS. `pay.listen(port)` starts a small HTTP server that answers on the path of `callbackUrl`; put HTTPS in front of it with a reverse proxy (Caddy, nginx), a Cloudflare Tunnel or your host's load balancer. The bot itself keeps its gateway connection as usual.

Already running a web server? Mount the handler instead:

```js
app.use(pay.handler());                         // Express: answers on callbackUrl's path, calls next() otherwise
http.createServer(pay.handler()).listen(8080);  // node:http

// Any other framework: pass the request URL (path with the raw query string) and the headers.
const { status, body } = await pay.handleCallback({ url: req.url, headers: req.headers });
```

The signature covers the query string exactly as it arrives, so always pass the raw URL, never a query rebuilt from parsed parameters.

## Creating payments

```js
// Card: the card providers require the customer's email (a slash command option or a modal).
await pay.createCardPayment({ amount: '9.99', currency: 'EUR', email: 'buyer@example.com', metadata });
await pay.createCardPayment({ amount: '9.99', email, provider: 'stripe', metadata });   // skip the provider list

// Hosted multi-coin page: every network you have a wallet for, or the ones you list.
await pay.createHostedPayment({ amount: '25', currency: 'USD', addFees: true, networks: ['btc', 'evm'], metadata });

// One coin in Discord: "btc", "ltc", "trc20_usdt", "erc20_usdc", "sol_sol"…
await pay.createCoinPayment({ coin: 'trc20_usdt', amount: '25', currency: 'USD', metadata });
```

`metadata` is yours: put the user id, the channel id and the product in it, and read it back in the events. `pay.availableCoins()` lists the coins you can take with your wallets; `pay.paygate.card.providers()` lists the card providers.

Coins are paid out to the wallet of their network: `evm` for ETH and tokens on ERC20, BEP20, Polygon, Arbitrum, Base, Optimism, Avalanche…, `trc20` for TRX and TRC20 tokens, `solana`, `ton`, `btc`, `ltc`, `doge`, `bitcoincash`, `xmr`, `zec`, `xrp`. A coin under its minimum is refused with a clear message.

A payment is a plain JSON object:

| Field | |
|---|---|
| `id` | 16 hex characters. |
| `method` | `card`, `hosted` or `coin`. |
| `status` | `pending`, `confirming` (crypto seen, not confirmed), `underpaid` or `paid`. |
| `amount`, `currency` | The price. |
| `url` | Payment link (card and hosted). |
| `coin`, `coinLabel`, `address`, `amountCoin`, `paymentUri` | Coin payments: what to send where. `pay.qrPng(payment)` is the QR code. |
| `expectedUsd` | Card: the price in USD when the payment was created. |
| `receivedFiat`, `receivedCoin` | Received so far: in USD for cards and in the payment's currency for crypto; and in the quoted coin. |
| `transactions` | Credited transactions: `txid`, `coin`, `value`, `valueFiat`, `at`. |
| `metadata` | Your data. |
| `notes` | Remarks, e.g. another coin was sent. |
| `createdAt`, `updatedAt`, `paidAt` | Milliseconds. |

## Sending payments

`pay.message(payment)` is a discord.js message payload: pass it to `interaction.reply()`, `interaction.editReply()`, `channel.send()` or `user.send()`.

```js
await interaction.editReply(pay.message(payment));
await interaction.reply({ ...pay.message(payment), flags: MessageFlags.Ephemeral });
await channel.send(pay.message(payment, { title: 'VIP access, 1 month', button: 'Pay now', color: 0x5865f2 }));
await interaction.reply({ ...pay.status(payment), flags: MessageFlags.Ephemeral });   // status embed
```

Card and hosted payments are an embed with a Pay link button. Coin payments are an embed with the amount and the address in code blocks (easy to copy) and the QR code as an attached image. Send payment messages as ephemeral replies, so only the buyer sees them.

The payload is plain Discord API JSON (`embeds`, `components`, and `files` with the QR code PNG), so it also works with other libraries.

## Events

```js
pay.on('paid', async (payment, event) => { … });        // the full amount arrived: deliver (once per payment)
pay.on('underpaid', async (payment, event) => { … });   // a payment arrived but it is not enough yet
pay.on('pending', async (payment, event) => { … });     // a crypto payment was seen, waiting for confirmations
pay.on('transaction', async (payment, event) => { … }); // every credited transaction
```

`event` holds `txid`, `coin`, `value`, `valueFiat` and `params` (every callback parameter). Listeners may be async. An error in a listener is logged and doesn't fail the callback, so PayGate.to won't call again: if delivery can fail, record it and retry from your own code.

## When is a payment paid?

- **Card**: card payouts arrive in USDC after the provider's fee, so a card payment is paid when at least 60% of its USD price has arrived (`tolerance.card`, the same default as the official plugins). This still catches a customer who edits the amount in the payment link. Only USDC and USDT count.
- **Crypto**: each confirmed transaction is valued at the current price of the coin that was paid, and the payment is paid when 99% of the price has arrived (`tolerance.crypto`). With `addFees`, the network fee is added.
- **Rate lock**: for a coin payment in Discord, the exact amount quoted to the customer is accepted for 3 hours (`rateLockMinutes`) even if the price falls meanwhile.
- **Several transactions** add up. Another coin sent to a coin payment counts at its value, with a note.
- **Repeats**: callbacks are repeated until answered. Each transaction is credited once, also when the repeats arrive together.

## Storing payments

Payments must survive a restart: the callback can arrive hours later. `JsonFileStore` keeps them in a JSON file (fine for one bot on one server). For more, implement `PaymentStore` on your database:

```js
const store = {
  async get(id) { return JSON.parse(await redis.get(`payment:${id}`) ?? 'null') ?? undefined; },
  async set(payment) { await redis.set(`payment:${payment.id}`, JSON.stringify(payment)); },
};
```

The default `MemoryStore` loses payments on restart; use it only to try things out.

## Options

| Option | |
|---|---|
| `apiDomain` | Required: your dedicated API endpoint (`api-….paygate.to`) or your own API domain. |
| `checkoutDomain` | Your own checkout domain; required for card and hosted payments. |
| `callbackUrl` | Required: public URL of the callback endpoint, without a query string. |
| `secret` | Required: at least 32 random characters, e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Keep it secret and keep it the same across restarts. |
| `wallets` | `card` (USDC on Polygon), `evm`, `btc`, `bitcoincash`, `ltc`, `doge`, `solana`, `trc20`, `xmr`, `zec`, `ton`, `xrp`, and `coins` for one coin: `{ coins: { erc20_usdt: '0x…' } }`. |
| `store` | Default `MemoryStore`. |
| `tolerance` | `{ card: 0.6, crypto: 0.99 }`. |
| `rateLockMinutes` | Default 180. |
| `branding` | White label of the hosted pages: `{ logo, background, theme, button }`. |
| `paygate` | Your own `PayGate` client from `paygate-to` (custom fetch, timeouts, callback keys). |
| `logger` | Where listener errors go (default `console`). |

`pay.paygate` is the full [PayGate.to SDK](https://github.com/paygate-to/paygate-node) client, for everything else (prices, conversion, swaps, affiliate wallets…).

## Errors

Creating a payment throws `InvalidArgumentError` for input that can't work (no wallet for the coin, an amount under the coin's minimum, a missing email), with a message you can show the customer, and `ApiError` or `TransportError` when PayGate.to can't be reached or refuses the request. All of them extend `PayGateError`.

The callback answers `403` for a bad signature or token, `404` for an unknown payment, `502` when the coin's price can't be fetched (PayGate.to calls again later) and `200 ok` otherwise.

## Example bots

[`examples/bot.mjs`](examples/bot.mjs) is a shop with a `/buy` slash command (method: card, hosted crypto page or a coin right in Discord; coin; email for cards) and `/payment id` for the status. It replies ephemerally, and tells the buyer by DM (or in the channel) on `paid`, `underpaid` and `pending`.

```bash
cd examples && npm install
export DISCORD_TOKEN=… PAYGATE_API_DOMAIN=api-yourshop-….paygate.to PAYGATE_CHECKOUT_DOMAIN=checkout.yourshop.com
export PAYGATE_CALLBACK_URL=https://bot.yourshop.com/paygate/callback
export PAYGATE_CALLBACK_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
export PAYGATE_USDC_WALLET=0x… PAYGATE_BTC_WALLET=bc1q… PAYGATE_EVM_WALLET=0x…
npm start
```

All settings are listed at the top of the file. Invite the bot with the `bot` and `applications.commands` scopes; it registers its commands when it starts.

## Testing

```bash
npm install
npm test
```

The tests use a fake PayGate.to API and their own signing key, and send the payloads with discord.js to a local Discord REST API. In your own tests, pass `paygate: new PayGate({ apiDomain, fetch: fakeFetch, callbacks: { keys: { v1: testPublicPem } } })` and sign callbacks with your test key (see `test/helpers.mjs`).

## Security notes

- Keep `secret` on your server, and keep it the same: it ties each callback to its payment, so a payment made to one payment's address can't be credited to another.
- Answer callbacks only through `listen()`, `handler()` or `handleCallback()`: they check PayGate.to's signature before anything else.
- Deliver on `paid` only. The payment link is visible to the customer and any coin can be sent to an address; the checks above are what make `paid` trustworthy.
- Use self-custodial wallets you control for payouts.

## License

MIT. See [LICENSE](LICENSE).
