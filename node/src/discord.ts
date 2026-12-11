import { statusLine, texts, ticker } from './text.js';
import type { Payment } from './types.js';

/** Colour of the embeds (PayGate violet). */
export const EMBED_COLOR = 0x7c3aed;
/** File name of the QR code attachment. */
export const QR_FILE = 'paygate-qr.png';

/** A message payload for discord.js (interaction.reply, channel.send, message.edit). Plain API JSON. */
export interface DiscordPaymentMessage {
  embeds: Array<Record<string, unknown>>;
  components: Array<Record<string, unknown>>;
  /** The QR code (coin payments), as discord.js file attachments. */
  files?: Array<{ attachment: Buffer; name: string }>;
}

export interface DiscordMessageOptions {
  /** Replaces the embed title. */
  title?: string;
  /** Replaces the label of the pay button (card and hosted). */
  button?: string;
  /** Embed colour. */
  color?: number;
}

/** discord.js message payload for a payment: an embed, a link button and, for coins, the QR code. */
export function discordMessage(payment: Payment, options: DiscordMessageOptions = {}): DiscordPaymentMessage {
  const t = texts(payment);
  const embed: Record<string, unknown> = {
    title: (options.title ?? t.title).slice(0, 256),
    description: t.subtitle,
    color: options.color ?? EMBED_COLOR,
    footer: { text: `Payment ${payment.id}` },
  };
  if (payment.method !== 'coin') {
    return {
      embeds: [embed],
      components: [{ type: 1, components: [{ type: 2, style: 5, label: (options.button ?? t.button).slice(0, 80), url: String(payment.url) }] }],
    };
  }
  embed.fields = [
    { name: 'Amount', value: `\`\`\`\n${payment.amountCoin} ${ticker(payment)}\n\`\`\``, inline: false },
    { name: 'Address', value: `\`\`\`\n${payment.address}\n\`\`\``, inline: false },
  ];
  const out: DiscordPaymentMessage = { embeds: [embed], components: [] };
  if (payment.qrPngBase64) {
    embed.image = { url: `attachment://${QR_FILE}` };
    out.files = [{ attachment: Buffer.from(payment.qrPngBase64, 'base64'), name: QR_FILE }];
  }
  return out;
}

/** An embed with the payment's status, for a status command or a notification. */
export function discordStatus(payment: Payment, options: { color?: number } = {}): { embeds: Array<Record<string, unknown>> } {
  return {
    embeds: [{
      title: texts(payment).title.slice(0, 256),
      description: statusLine(payment),
      color: payment.status === 'paid' ? 0x16a34a : options.color ?? EMBED_COLOR,
      footer: { text: `Payment ${payment.id}` },
    }],
  };
}
