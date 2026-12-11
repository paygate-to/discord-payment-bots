import { PayGateBot } from './core.js';
import { discordMessage, discordStatus, type DiscordMessageOptions, type DiscordPaymentMessage } from './discord.js';
import type { Payment } from './types.js';

/**
 * PayGate.to payments for Discord bots: card, hosted multi-coin and in-chat crypto payments, with
 * the signed callback verified and a "paid" event when the money has arrived.
 *
 *   const pay = new PayGateDiscord({ apiDomain, checkoutDomain, callbackUrl, secret, wallets: { card: '0x…', btc: 'bc1…' } });
 *   const payment = await pay.createCardPayment({ amount: '9.99', email, metadata: { userId: interaction.user.id } });
 *   await interaction.reply({ ...pay.message(payment), ephemeral: true });
 *   pay.on('paid', async (payment) => (await client.users.fetch(payment.metadata.userId)).send('Thank you!'));
 *   await pay.listen(8080);
 */
export class PayGateDiscord extends PayGateBot {
  /** discord.js message payload: embed, link button and, for coin payments, the QR code attachment. */
  message(payment: Payment, options: DiscordMessageOptions = {}): DiscordPaymentMessage {
    return discordMessage(payment, options);
  }

  /** An embed with the payment's status. */
  status(payment: Payment): { embeds: Array<Record<string, unknown>> } {
    return discordStatus(payment);
  }
}

export {
  PayGateBot,
  networkOf,
  type PayGateBotOptions,
  type Wallets,
  type CardPaymentOptions,
  type HostedPaymentOptions,
  type CoinPaymentOptions,
  type CallbackRequest,
  type CallbackResponse,
  type PaymentListener,
  type PaymentEventName,
} from './core.js';
export { MemoryStore, JsonFileStore, type PaymentStore } from './store.js';
export type { Payment, PaymentEvent, PaymentMethod, PaymentStatus, PaymentTransaction } from './types.js';
export { discordMessage, discordStatus, EMBED_COLOR, QR_FILE, type DiscordMessageOptions, type DiscordPaymentMessage } from './discord.js';
export { texts, statusLine, type PaymentTexts } from './text.js';
export { PayGate, CallbackToken, CallbackData, PayGateError, InvalidArgumentError, ApiError, TransportError, coinId, HOSTED_NETWORKS } from 'paygate-to';
