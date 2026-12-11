"""PayGate.to payments for Discord bots (discord.py): card, hosted multi-coin and in-chat crypto
payments, with the signed callback verified and a "paid" event when the money has arrived.

    from paygate_discord import PayGateDiscord

    pay = PayGateDiscord(api_domain, checkout_domain, callback_url=..., secret=..., wallets={"card": "0x…", "btc": "bc1q…"})
    payment = await pay.create_card_payment("9.99", email, metadata={"user_id": interaction.user.id})
    await interaction.response.send_message(**pay.message(payment), ephemeral=True)

    @pay.on("paid")
    async def deliver(payment, event):
        user = await client.fetch_user(payment.metadata["user_id"])
        await user.send("Thank you!")

    await pay.start_server(8080)
"""

from paygate_to import HOSTED_NETWORKS, ApiError, AsyncPayGate, InvalidArgumentError, PayGateError, TransportError, coin_id

from ._core import EVENTS, PayGateBot, network_of
from ._store import JsonFileStore, MemoryStore, PaymentStore
from ._text import PaymentTexts, status_line, texts
from ._types import Payment, PaymentEvent, PaymentTransaction
from .messages import EMBED_COLOR, QR_FILE, discord_message, discord_payload, discord_status, discord_status_payload

__version__ = "1.0.0"


class PayGateDiscord(PayGateBot):
    """PayGateBot with Discord messages."""

    def message(self, payment: Payment, title=None, button=None, color=None) -> dict:
        """discord.py keyword arguments: embed, link button view and, for coin payments, the QR code file."""
        return discord_message(payment, title=title, button=button, color=color)

    def status(self, payment: Payment) -> dict:
        """discord.py keyword arguments with the payment's status embed."""
        return discord_status(payment)


__all__ = [
    "PayGateDiscord",
    "PayGateBot",
    "EVENTS",
    "network_of",
    "Payment",
    "PaymentEvent",
    "PaymentTransaction",
    "PaymentStore",
    "MemoryStore",
    "JsonFileStore",
    "discord_message",
    "discord_payload",
    "discord_status",
    "discord_status_payload",
    "EMBED_COLOR",
    "QR_FILE",
    "PaymentTexts",
    "texts",
    "status_line",
    "AsyncPayGate",
    "HOSTED_NETWORKS",
    "coin_id",
    "PayGateError",
    "InvalidArgumentError",
    "ApiError",
    "TransportError",
]
