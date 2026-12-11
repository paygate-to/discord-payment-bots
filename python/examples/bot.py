"""A discord.py bot that sells one product with a /buy slash command: by card, on the hosted crypto
page, or in a coin of the customer's choice right in Discord.

  DISCORD_TOKEN            bot token (Developer Portal > Bot)
  PAYGATE_API_DOMAIN       your dedicated API endpoint (api-….paygate.to) or your own API domain
  PAYGATE_CHECKOUT_DOMAIN  your own checkout domain (card and hosted payments)
  PAYGATE_CALLBACK_URL     public https URL that reaches this bot's port, e.g. https://bot.example.com/paygate/callback
  PAYGATE_CALLBACK_SECRET  python -c "import secrets; print(secrets.token_hex(32))"
  PAYGATE_USDC_WALLET      your USDC wallet on Polygon, for card payments
  PAYGATE_BTC_WALLET, PAYGATE_EVM_WALLET, PAYGATE_TRC20_WALLET, PAYGATE_LTC_WALLET, PAYGATE_SOLANA_WALLET…
                           your crypto wallets (any of: evm btc bitcoincash ltc doge solana trc20 xmr zec ton xrp)
  PAYGATE_COINS            coins offered by /buy, default "btc,trc20_usdt,erc20_usdt,ltc" (at most 25)
  PRICE, CURRENCY          default 9.99 USD
  PORT                     callback server port, default 8080
  PAYMENTS_FILE            default ./payments.json

    pip install paygate-discord && python bot.py
"""

import logging
import os
import re
import sys
from typing import Optional

import discord
from discord import app_commands

from paygate_discord import HOSTED_NETWORKS, InvalidArgumentError, JsonFileStore, PayGateDiscord, PayGateError


def env(name, default=None):
    value = os.environ.get(name) or default
    if value is None:
        sys.exit(f"Set the {name} environment variable (see the top of bot.py).")
    return value


wallets = {"card": os.environ.get("PAYGATE_USDC_WALLET")}
for network in HOSTED_NETWORKS:
    if os.environ.get(f"PAYGATE_{network.upper()}_WALLET"):
        wallets[network] = os.environ[f"PAYGATE_{network.upper()}_WALLET"]

pay = PayGateDiscord(
    env("PAYGATE_API_DOMAIN"),
    os.environ.get("PAYGATE_CHECKOUT_DOMAIN"),
    callback_url=env("PAYGATE_CALLBACK_URL"),
    secret=env("PAYGATE_CALLBACK_SECRET"),
    wallets=wallets,
    store=JsonFileStore(env("PAYMENTS_FILE", "./payments.json")),
)

PRODUCT = {"name": "VIP access", "price": env("PRICE", "9.99"), "currency": env("CURRENCY", "USD")}
COINS = [c.strip() for c in env("PAYGATE_COINS", "btc,trc20_usdt,erc20_usdt,ltc").split(",") if c.strip()][:25]
EMAIL = r"^[^\s@]+@[^\s@]+\.[^\s@]+$"


def coin_label(coin):
    chain, _, ticker = coin.rpartition("_")
    return f"{ticker.upper()} ({chain.upper()})" if chain else ticker.upper()


class Shop(discord.Client):
    def __init__(self):
        super().__init__(intents=discord.Intents.default())
        self.tree = app_commands.CommandTree(self)

    async def setup_hook(self):
        self.callback_server = await pay.start_server(int(env("PORT", "8080")))
        logging.info("Callbacks on %s", pay.callback_url)
        await self.tree.sync()

    async def close(self):
        if getattr(self, "callback_server", None):
            await self.callback_server.cleanup()
        await super().close()


client = Shop()


@client.tree.command(name="buy", description=f"Buy {PRODUCT['name']} for {PRODUCT['price']} {PRODUCT['currency']}")
@app_commands.describe(method="How to pay", coin="Coin to pay here", email="Your email, for card payments (card providers send the receipt)")
@app_commands.choices(
    method=[
        app_commands.Choice(name="Card (Visa, Mastercard, Apple Pay, Google Pay)", value="card"),
        app_commands.Choice(name="Crypto: choose the coin on the payment page", value="hosted"),
        app_commands.Choice(name="Crypto: pay a coin right here", value="coin"),
    ],
    coin=[app_commands.Choice(name=coin_label(c), value=c) for c in COINS],
)
async def buy(interaction: discord.Interaction, method: app_commands.Choice[str], coin: Optional[app_commands.Choice[str]] = None, email: Optional[str] = None):
    if method.value == "card" and not re.match(EMAIL, (email or "").strip()):
        await interaction.response.send_message("Card payments need your email: `/buy method:Card email:you@example.com`.", ephemeral=True)
        return
    if method.value == "coin" and coin is None:
        await interaction.response.send_message("Choose the coin: `/buy method:Crypto here coin:…`.", ephemeral=True)
        return
    # Creating a payment takes a few API calls: acknowledge within Discord's 3 seconds first.
    await interaction.response.defer(ephemeral=True, thinking=True)
    metadata = {"user_id": interaction.user.id, "channel_id": interaction.channel_id}
    try:
        if method.value == "card":
            payment = await pay.create_card_payment(PRODUCT["price"], email.strip(), PRODUCT["currency"], metadata=metadata)
        elif method.value == "hosted":
            payment = await pay.create_hosted_payment(PRODUCT["price"], PRODUCT["currency"], metadata=metadata)
        else:
            payment = await pay.create_coin_payment(coin.value, PRODUCT["price"], PRODUCT["currency"], metadata=metadata)
    except InvalidArgumentError as error:
        await interaction.followup.send(str(error), ephemeral=True)
        return
    except PayGateError:
        logging.exception("Payment failed")
        await interaction.followup.send("The payment could not be created, please try again.", ephemeral=True)
        return
    await interaction.followup.send(f"Payment id: `{payment.id}`", **pay.message(payment), ephemeral=True)


@client.tree.command(name="payment", description="Status of a payment")
@app_commands.describe(id="Payment id")
async def payment_status(interaction: discord.Interaction, id: str):
    payment = await pay.get_payment(id.strip())
    if payment is None or payment.metadata.get("user_id") != interaction.user.id:
        await interaction.response.send_message("Unknown payment.", ephemeral=True)
        return
    await interaction.response.send_message(**pay.status(payment), ephemeral=True)


async def notify(payment, content=None, **kwargs):
    """Tells the buyer (by DM, else in the channel of the purchase)."""
    try:
        user = await client.fetch_user(payment.metadata["user_id"])
        await user.send(content, **kwargs)
    except discord.HTTPException:
        channel = client.get_channel(payment.metadata["channel_id"]) or await client.fetch_channel(payment.metadata["channel_id"])
        await channel.send(f"<@{payment.metadata['user_id']}> {content or ''}".strip(), **kwargs)


# PayGate.to confirmed the payment and the full amount arrived: deliver.
@pay.on("paid")
async def paid(payment, event):
    await notify(payment, f"✅ Payment received, thank you! Here is your {PRODUCT['name']}: https://example.com/vip")


@pay.on("underpaid")
async def underpaid(payment, event):
    await notify(payment, **pay.status(payment))


@pay.on("pending")
async def pending(payment, event):
    await notify(payment, "⏳ Payment seen on the blockchain, waiting for confirmations…")


if __name__ == "__main__":
    client.run(env("DISCORD_TOKEN"), root_logger=True)
