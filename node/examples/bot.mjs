// A discord.js bot that sells one product with a /buy slash command: by card, on the hosted crypto
// page, or in a coin of the customer's choice right in Discord.
//
//   DISCORD_TOKEN            bot token (Developer Portal > Bot)
//   PAYGATE_API_DOMAIN       your dedicated API endpoint (api-….paygate.to) or your own API domain
//   PAYGATE_CHECKOUT_DOMAIN  your own checkout domain (card and hosted payments)
//   PAYGATE_CALLBACK_URL     public https URL that reaches this bot's port, e.g. https://bot.example.com/paygate/callback
//   PAYGATE_CALLBACK_SECRET  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
//   PAYGATE_USDC_WALLET      your USDC wallet on Polygon, for card payments
//   PAYGATE_BTC_WALLET, PAYGATE_EVM_WALLET, PAYGATE_TRC20_WALLET, PAYGATE_LTC_WALLET, PAYGATE_SOLANA_WALLET…
//                            your crypto wallets (any of: evm btc bitcoincash ltc doge solana trc20 xmr zec ton xrp)
//   PAYGATE_COINS            coins offered by /buy, default "btc,trc20_usdt,erc20_usdt,ltc" (at most 25)
//   PRICE, CURRENCY          default 9.99 USD
//   PORT                     callback server port, default 8080
//   PAYMENTS_FILE            default ./payments.json
//
//   npm install && npm start
import { pathToFileURL } from 'node:url';
import { Client, Events, GatewayIntentBits, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { HOSTED_NETWORKS, InvalidArgumentError, JsonFileStore, PayGateDiscord, PayGateError } from 'paygate-discord';

const env = (name, fallback) => {
  const value = process.env[name] || fallback;
  if (value === undefined) {
    console.error(`Set the ${name} environment variable (see the top of bot.mjs).`);
    process.exit(1);
  }
  return value;
};

const wallets = { card: process.env.PAYGATE_USDC_WALLET };
for (const network of HOSTED_NETWORKS) {
  const value = process.env[`PAYGATE_${network.toUpperCase()}_WALLET`];
  if (value) wallets[network] = value;
}

export const pay = new PayGateDiscord({
  apiDomain: env('PAYGATE_API_DOMAIN'),
  checkoutDomain: process.env.PAYGATE_CHECKOUT_DOMAIN,
  callbackUrl: env('PAYGATE_CALLBACK_URL'),
  secret: env('PAYGATE_CALLBACK_SECRET'),
  wallets,
  store: new JsonFileStore(env('PAYMENTS_FILE', './payments.json')),
});

const PRODUCT = { name: 'VIP access', price: env('PRICE', '9.99'), currency: env('CURRENCY', 'USD') };
const COINS = env('PAYGATE_COINS', 'btc,trc20_usdt,erc20_usdt,ltc').split(',').map((c) => c.trim()).filter(Boolean).slice(0, 25);
const coinLabel = (coin) => coin.replace(/^[a-z0-9-]+_/, '').toUpperCase() + (coin.includes('_') ? ` (${coin.split('_')[0].toUpperCase()})` : '');

export const commands = [
  new SlashCommandBuilder()
    .setName('buy')
    .setDescription(`Buy ${PRODUCT.name} for ${PRODUCT.price} ${PRODUCT.currency}`)
    .addStringOption((o) => o.setName('method').setDescription('How to pay').setRequired(true).addChoices(
      { name: 'Card (Visa, Mastercard, Apple Pay, Google Pay)', value: 'card' },
      { name: 'Crypto: choose the coin on the payment page', value: 'hosted' },
      { name: 'Crypto: pay a coin right here', value: 'coin' },
    ))
    .addStringOption((o) => o.setName('coin').setDescription('Coin to pay here').addChoices(...COINS.map((c) => ({ name: coinLabel(c), value: c }))))
    .addStringOption((o) => o.setName('email').setDescription('Your email, for card payments (card providers send the receipt)')),
  new SlashCommandBuilder()
    .setName('payment')
    .setDescription('Status of a payment')
    .addStringOption((o) => o.setName('id').setDescription('Payment id').setRequired(true)),
].map((c) => c.toJSON());

/** Handles the slash commands. Exported so it can be tested without Discord. */
export async function onInteraction(interaction) {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === 'payment') {
      const payment = await pay.getPayment(interaction.options.getString('id', true).trim());
      if (!payment || payment.metadata.userId !== interaction.user.id) {
        return await interaction.reply({ content: 'Unknown payment.', flags: MessageFlags.Ephemeral });
      }
      return await interaction.reply({ ...pay.status(payment), flags: MessageFlags.Ephemeral });
    }
    const method = interaction.options.getString('method', true);
    const email = interaction.options.getString('email')?.trim();
    const coin = interaction.options.getString('coin');
    if (method === 'card' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? '')) {
      return await interaction.reply({ content: 'Card payments need your email: `/buy method:Card email:you@example.com`.', flags: MessageFlags.Ephemeral });
    }
    if (method === 'coin' && !coin) {
      return await interaction.reply({ content: 'Choose the coin: `/buy method:Crypto here coin:…`.', flags: MessageFlags.Ephemeral });
    }
    // Creating a payment takes a few API calls: acknowledge within Discord's 3 seconds first.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const metadata = { userId: interaction.user.id, channelId: interaction.channelId };
    const options = { amount: PRODUCT.price, currency: PRODUCT.currency, metadata };
    const payment = method === 'card'
      ? await pay.createCardPayment({ ...options, email })
      : method === 'hosted'
        ? await pay.createHostedPayment(options)
        : await pay.createCoinPayment({ ...options, coin });
    await interaction.editReply({ content: `Payment id: \`${payment.id}\``, ...pay.message(payment) });
  } catch (error) {
    console.error(error);
    const content = error instanceof InvalidArgumentError ? error.message : error instanceof PayGateError ? 'The payment could not be created, please try again.' : 'Something went wrong.';
    if (interaction.deferred || interaction.replied) await interaction.editReply({ content, embeds: [], components: [], files: [] }).catch(() => {});
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

/** Tells the buyer (by DM, else in the channel of the purchase). */
export async function notify(client, payment, message) {
  try {
    const user = await client.users.fetch(payment.metadata.userId);
    await user.send(message);
  } catch {
    const channel = await client.channels.fetch(payment.metadata.channelId).catch(() => null);
    const mention = `<@${payment.metadata.userId}>`;
    if (channel?.isSendable()) await channel.send(typeof message === 'string' ? { content: `${mention} ${message}` } : { content: mention, ...message });
  }
}

async function main() {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  // PayGate.to confirmed the payment and the full amount arrived: deliver.
  pay.on('paid', (payment) => notify(client, payment, `✅ Payment received, thank you! Here is your ${PRODUCT.name}: https://example.com/vip`));
  pay.on('underpaid', (payment) => notify(client, payment, pay.status(payment)));
  pay.on('pending', (payment) => notify(client, payment, '⏳ Payment seen on the blockchain, waiting for confirmations…'));

  client.on(Events.InteractionCreate, onInteraction);
  client.once(Events.ClientReady, async (ready) => {
    await ready.application.commands.set(commands);
    console.log(`${ready.user.tag} is running; /buy is registered`);
  });

  await pay.listen(Number(env('PORT', '8080')));
  console.log(`Callbacks on port ${env('PORT', '8080')} (${pay.callbackUrl})`);
  await client.login(env('DISCORD_TOKEN'));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
