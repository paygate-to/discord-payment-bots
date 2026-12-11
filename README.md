# PayGate.to for Discord bots

Take card and crypto payments in a Discord bot, with every payment forwarded instantly to your own wallet. No KYC.

- **Card**: Visa, Mastercard, Apple Pay, Google Pay and more. The bot sends a Pay button; you receive USDC on Polygon.
- **Crypto, hosted page**: the customer picks the coin (Bitcoin, Ethereum, USDT, USDC, Solana, Monero, TON, XRP…) on the payment page.
- **Crypto in Discord**: the bot sends an embed with the QR code, the exact amount and the address.
- **Paid event**: PayGate.to's signed callback is verified, each transaction is credited once, the amount received is checked, and your code gets a `paid` event to deliver the goods (a role, a key, a DM…).

| | Package | Library | Docs |
|---|---|---|---|
| Node.js 18+ | [`paygate-discord`](https://www.npmjs.com/package/paygate-discord) on npm | discord.js 14 | [node/README.md](node/README.md) |
| Python 3.9+ | [`paygate-discord`](https://pypi.org/project/paygate-discord/) on PyPI | discord.py 2.3+ | [python/README.md](python/README.md) |

Both are built on the PayGate.to SDKs ([Node.js](https://github.com/paygate-to/paygate-node), [Python](https://github.com/paygate-to/python-sdk)) and behave the same way.

## In a few lines

```js
// Node.js, discord.js
const pay = new PayGateDiscord({ apiDomain, checkoutDomain, callbackUrl, secret, wallets: { card: '0x…', btc: 'bc1q…' } });
await interaction.deferReply({ flags: MessageFlags.Ephemeral });
const payment = await pay.createCardPayment({ amount: '9.99', email, metadata: { userId: interaction.user.id } });
await interaction.editReply(pay.message(payment));
pay.on('paid', async (payment) => (await client.users.fetch(payment.metadata.userId)).send('✅ Thank you!'));
await pay.listen(8080);
```

```python
# Python, discord.py
pay = PayGateDiscord(api_domain, checkout_domain, callback_url=..., secret=..., wallets={"card": "0x…", "btc": "bc1q…"})
await interaction.response.defer(ephemeral=True, thinking=True)
payment = await pay.create_coin_payment("btc", "9.99", metadata={"user_id": interaction.user.id})
await interaction.followup.send(**pay.message(payment), ephemeral=True)

@pay.on("paid")
async def paid(payment, event):
    await (await client.fetch_user(payment.metadata["user_id"])).send("✅ Thank you!")

await pay.start_server(8080)
```

## What you need

- A dedicated API endpoint (`api-yourshop-….paygate.to`, free) or your own API domain, and your own checkout domain for the card and hosted payment pages: see the [custom domain guide](https://paygate.to/white-label-api-custom-domain-guide/).
- Your payout wallets: a USDC wallet on Polygon for cards, and a wallet for each crypto network you accept.
- A public HTTPS URL for the callback server that runs next to your bot (a reverse proxy or a tunnel in front of its port).

## Example bots

A shop with a `/buy` slash command (card, hosted crypto page or a coin right in Discord) and `/payment` for the status, replying ephemerally and telling the buyer when the payment is pending, underpaid or paid:

- [node/examples/bot.mjs](node/examples/bot.mjs) (discord.js)
- [python/examples/bot.py](python/examples/bot.py) (discord.py)

## License

MIT. See [LICENSE](LICENSE).
