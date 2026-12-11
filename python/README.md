# PayGate.to for Discord bots (Python)

Take card and crypto payments in a Discord bot, with every payment forwarded instantly to your own wallet. No KYC.

- **Card**: Visa, Mastercard, Apple Pay, Google Pay and more. The bot sends a Pay button; you receive USDC on Polygon.
- **Crypto, hosted page**: the customer picks the coin (Bitcoin, Ethereum, USDT, USDC, Solana, Monero, TON, XRP…) on the payment page.
- **Crypto in Discord**: the bot sends an embed with the QR code, the exact amount and the address.
- **Paid event**: PayGate.to's signed callback is verified, the amount received is checked, and your code gets a `paid` event to deliver the goods.

Works with [discord.py](https://discordpy.readthedocs.io) 2.3+, and with any other library through plain Discord API JSON. Python 3.9 or newer, asyncio, fully typed. Built on the [PayGate.to Python SDK](https://github.com/paygate-to/python-sdk).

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
pip install paygate-discord
```

## Quick start

```python
import os
import discord
from discord import app_commands
from paygate_discord import JsonFileStore, PayGateDiscord

pay = PayGateDiscord(
    "api-yourshop-1a2b3c4d5e6f7a8b9c0d1e2f.paygate.to",       # your dedicated endpoint or own API domain
    "checkout.yourshop.com",                                  # your own checkout domain
    callback_url="https://bot.yourshop.com/paygate/callback",  # public URL of this bot's callback server
    secret=os.environ["PAYGATE_CALLBACK_SECRET"],              # 64 random hex characters
    wallets={"card": "0xYourPolygonUsdcWallet", "btc": "bc1qYourBitcoinWallet", "evm": "0xYourEvmWallet"},
    store=JsonFileStore("payments.json"),
)

class Shop(discord.Client):
    def __init__(self):
        super().__init__(intents=discord.Intents.default())
        self.tree = app_commands.CommandTree(self)

    async def setup_hook(self):
        await pay.start_server(8080)                          # the callback server
        await self.tree.sync()

client = Shop()

@client.tree.command(name="buy", description="Buy VIP access for 9.99 USD")
async def buy(interaction: discord.Interaction):
    # Creating a payment takes a few API calls: acknowledge within Discord's 3 seconds first.
    await interaction.response.defer(ephemeral=True, thinking=True)
    payment = await pay.create_hosted_payment("9.99", metadata={"user_id": interaction.user.id})
    await interaction.followup.send(**pay.message(payment), ephemeral=True)   # embed and "Pay 9.99 USD" button

@pay.on("paid")
async def paid(payment, event):
    user = await client.fetch_user(payment.metadata["user_id"])
    await user.send("✅ Payment received, thank you!")

client.run(os.environ["DISCORD_TOKEN"])
```

The first argument is your free dedicated endpoint from the [custom domain guide](https://paygate.to/white-label-api-custom-domain-guide/#dedicated-endpoint), or your own API domain. The second is your own domain for the hosted payment pages (card and hosted crypto payments need it). No domain name? Use the free `workers.dev` address of a Cloudflare worker ([no-domain setup](https://paygate.to/white-label-api-custom-domain-guide/#no-domain)).

## How it works

1. `create_card_payment()`, `create_hosted_payment()` or `create_coin_payment()` creates the payment with PayGate.to and saves it in the store. Its callback URL carries the payment id and a secret token.
2. You send it to the customer: an embed with a Pay button, or with the QR code and the address.
3. The customer pays. PayGate.to forwards the money to your wallet and calls your callback URL, signed with its RSA key.
4. The callback server checks the signature and the token, credits each transaction once, checks the amount and fires `paid` (or `underpaid`). Your listener delivers.

## The callback URL

PayGate.to calls `callback_url` when a payment arrives, so it must be reachable from the internet over HTTPS. `await pay.start_server(port)` starts an aiohttp server (in your bot's event loop) that answers on the path of `callback_url`; put HTTPS in front of it with a reverse proxy (Caddy, nginx), a Cloudflare Tunnel or your host's load balancer. Start it in your client's `setup_hook`. The bot keeps its gateway connection as usual.

Already running a web server? Mount the handler instead:

```python
app.router.add_get(pay.callback_path, pay.aiohttp_handler)          # aiohttp

# Any other framework: pass the path with the raw query string, and the headers.
status, body = await pay.handle_callback(raw_path_and_query, headers)
```

The signature covers the query string exactly as it arrives, so always pass the raw query string, never one rebuilt from parsed parameters.

## Creating payments

```python
# Card: the card providers require the customer's email (a slash command option or a modal).
await pay.create_card_payment("9.99", "buyer@example.com", "EUR", metadata=metadata)
await pay.create_card_payment("9.99", email, provider="stripe", metadata=metadata)     # skip the provider list

# Hosted multi-coin page: every network you have a wallet for, or the ones you list.
await pay.create_hosted_payment("25", "USD", add_fees=True, networks=["btc", "evm"], metadata=metadata)

# One coin in Discord: "btc", "ltc", "trc20_usdt", "erc20_usdc", "sol_sol"…
await pay.create_coin_payment("trc20_usdt", "25", "USD", metadata=metadata)
```

`metadata` is yours: put the user id, the channel id and the product in it (JSON values), and read it back in the events. `await pay.available_coins()` lists the coins you can take with your wallets; `await pay.paygate.card.providers()` lists the card providers.

Coins are paid out to the wallet of their network: `evm` for ETH and tokens on ERC20, BEP20, Polygon, Arbitrum, Base, Optimism, Avalanche…, `trc20` for TRX and TRC20 tokens, `solana`, `ton`, `btc`, `ltc`, `doge`, `bitcoincash`, `xmr`, `zec`, `xrp`. A coin under its minimum is refused with a clear message.

A `Payment` has:

| Field | |
|---|---|
| `id` | 16 hex characters. |
| `method` | `card`, `hosted` or `coin`. |
| `status` | `pending`, `confirming` (crypto seen, not confirmed), `underpaid` or `paid` (also `payment.paid`). |
| `amount`, `currency` | The price. |
| `url` | Payment link (card and hosted). |
| `coin`, `coin_label`, `address`, `amount_coin`, `payment_uri`, `qr_png` | Coin payments: what to send where, and the QR code as PNG bytes. |
| `expected_usd` | Card: the price in USD when the payment was created. |
| `received_fiat`, `received_coin` | Received so far: in USD for cards and in the payment's currency for crypto; and in the quoted coin. |
| `transactions` | Credited transactions: `txid`, `coin`, `value`, `value_fiat`, `at`. |
| `metadata` | Your data. |
| `notes` | Remarks, e.g. another coin was sent. |
| `created_at`, `updated_at`, `paid_at` | Unix time. |

Amounts are decimal strings: use `Decimal(payment.received_fiat)` for arithmetic.

## Sending payments

`pay.message(payment)` returns discord.py keyword arguments (`embed`, a link button `view`, and for coin payments the QR code `file`): pass them to `send()`, `interaction.response.send_message()` or `interaction.followup.send()`. Call it inside the bot's event loop (discord.py views need one).

```python
await interaction.followup.send(**pay.message(payment), ephemeral=True)
await channel.send(**pay.message(payment, title="VIP access, 1 month", button="Pay now", color=0x5865F2))
await interaction.response.send_message(**pay.status(payment), ephemeral=True)    # status embed
```

Card and hosted payments are an embed with a Pay link button. Coin payments are an embed with the amount and the address in code blocks (easy to copy) and the QR code as an attached image. Send payment messages as ephemeral replies, so only the buyer sees them.

With another library (hikari, interactions.py, raw HTTP), `discord_payload(payment)` returns the same message as Discord API JSON (`embeds`, `components`); attach `payment.qr_png` as `QR_FILE` for coin payments.

## Events

```python
@pay.on("paid")            # the full amount arrived: deliver (once per payment)
async def paid(payment, event): ...

@pay.on("underpaid")       # a payment arrived but it is not enough yet
async def underpaid(payment, event): ...

@pay.on("pending")         # a crypto payment was seen, waiting for confirmations
async def pending(payment, event): ...

pay.on("transaction", log_transaction)   # every credited transaction; on() also takes the function directly
```

`event` holds `txid`, `coin`, `value`, `value_fiat` and `params` (every callback parameter). Listeners may be sync or async. An error in a listener is logged (logger `paygate`) and doesn't fail the callback, so PayGate.to won't call again: if delivery can fail, record it and retry from your own code.

## When is a payment paid?

- **Card**: card payouts arrive in USDC after the provider's fee, so a card payment is paid when at least 60% of its USD price has arrived (`card_tolerance`, the same default as the official plugins). This still catches a customer who edits the amount in the payment link. Only USDC and USDT count.
- **Crypto**: each confirmed transaction is valued at the current price of the coin that was paid, and the payment is paid when 99% of the price has arrived (`crypto_tolerance`). With `add_fees`, the network fee is added.
- **Rate lock**: for a coin payment in Discord, the exact amount quoted to the customer is accepted for 3 hours (`rate_lock_minutes`) even if the price falls meanwhile.
- **Several transactions** add up. Another coin sent to a coin payment counts at its value, with a note.
- **Repeats**: callbacks are repeated until answered. Each transaction is credited once, also when the repeats arrive together.

## Storing payments

Payments must survive a restart: the callback can arrive hours later. `JsonFileStore` keeps them in a JSON file (fine for one bot on one server). For more, implement the `PaymentStore` protocol on your database:

```python
class RedisStore:
    async def get(self, payment_id):
        raw = await redis.get(f"payment:{payment_id}")
        return Payment.from_dict(json.loads(raw)) if raw else None

    async def set(self, payment):
        await redis.set(f"payment:{payment.id}", json.dumps(payment.to_dict()))
```

The default `MemoryStore` loses payments on restart; use it only to try things out.

## Options

| Argument | |
|---|---|
| `api_domain` | Required (first argument): your dedicated API endpoint (`api-….paygate.to`) or your own API domain. |
| `checkout_domain` | Second argument: your own checkout domain; required for card and hosted payments. |
| `callback_url` | Required: public URL of the callback endpoint, without a query string. |
| `secret` | Required: at least 32 random characters, e.g. `python -c "import secrets; print(secrets.token_hex(32))"`. Keep it secret and keep it the same across restarts. |
| `wallets` | `card` (USDC on Polygon), `evm`, `btc`, `bitcoincash`, `ltc`, `doge`, `solana`, `trc20`, `xmr`, `zec`, `ton`, `xrp`, and `coins` for one coin: `{"coins": {"erc20_usdt": "0x…"}}`. |
| `store` | Default `MemoryStore()`. |
| `card_tolerance`, `crypto_tolerance` | Default 0.6 and 0.99. |
| `rate_lock_minutes` | Default 180. |
| `branding` | White label of the hosted pages: `{"logo", "background", "theme", "button"}`. |
| `paygate` | Your own `AsyncPayGate` client from `paygate-to` (custom transport, timeouts, callback keys). |

`pay.paygate` is the full [PayGate.to SDK](https://github.com/paygate-to/python-sdk) async client, for everything else (prices, conversion, swaps, affiliate wallets…).

## Errors

Creating a payment raises `InvalidArgumentError` for input that can't work (no wallet for the coin, an amount under the coin's minimum, a missing email), with a message you can show the customer, and `ApiError` or `TransportError` when PayGate.to can't be reached or refuses the request. All of them derive from `PayGateError`.

The callback answers `403` for a bad signature or token, `404` for an unknown payment, `502` when the coin's price can't be fetched (PayGate.to calls again later) and `200 ok` otherwise.

## Example bots

[`examples/bot.py`](examples/bot.py) is a shop with a `/buy` slash command (method: card, hosted crypto page or a coin right in Discord; coin; email for cards) and `/payment id` for the status. It replies ephemerally, and tells the buyer by DM (or in the channel) on `paid`, `underpaid` and `pending`.

```bash
pip install paygate-discord
cd examples
export DISCORD_TOKEN=… PAYGATE_API_DOMAIN=api-yourshop-….paygate.to PAYGATE_CHECKOUT_DOMAIN=checkout.yourshop.com
export PAYGATE_CALLBACK_URL=https://bot.yourshop.com/paygate/callback
export PAYGATE_CALLBACK_SECRET=$(python -c "import secrets; print(secrets.token_hex(32))")
export PAYGATE_USDC_WALLET=0x… PAYGATE_BTC_WALLET=bc1q… PAYGATE_EVM_WALLET=0x…
python bot.py
```

All settings are listed at the top of the file. Invite the bot with the `bot` and `applications.commands` scopes; it registers its commands when it starts.

## Testing

```bash
pip install -e ".[test]"
pytest
```

The tests use a fake PayGate.to API and their own signing key, and send the messages with discord.py to a local Discord REST API. In your own tests, pass `paygate=AsyncPayGate(api_domain, transport=fake, callback_keys={"v1": test_public_pem})` and sign callbacks with your test key (see `tests/conftest.py`).

## Security notes

- Keep `secret` on your server, and keep it the same: it ties each callback to its payment, so a payment made to one payment's address can't be credited to another.
- Answer callbacks only through `start_server()`, `aiohttp_handler` or `handle_callback()`: they check PayGate.to's signature before anything else.
- Deliver on `paid` only. The payment link is visible to the customer and any coin can be sent to an address; the checks above are what make `paid` trustworthy.
- Use self-custodial wallets you control for payouts.

## License

MIT. See [LICENSE](LICENSE).
