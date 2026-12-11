"""Discord messages for payments: discord.py objects, or plain API JSON for any other library."""

from __future__ import annotations

import io
from typing import Any, Dict, Optional

from ._text import status_line, texts, ticker
from ._types import Payment

#: Colour of the embeds (PayGate violet).
EMBED_COLOR = 0x7C3AED
#: File name of the QR code attachment.
QR_FILE = "paygate-qr.png"


def discord_payload(payment: Payment, title: Optional[str] = None, button: Optional[str] = None, color: Optional[int] = None) -> Dict[str, Any]:
    """The message as Discord API JSON: {"embeds": [...], "components": [...]} (no library needed).
    For coin payments, attach payment.qr_png as QR_FILE: the embed shows it."""
    t = texts(payment)
    embed: Dict[str, Any] = {
        "title": (title or t.title)[:256],
        "description": t.subtitle,
        "color": EMBED_COLOR if color is None else color,
        "footer": {"text": f"Payment {payment.id}"},
    }
    if payment.method != "coin":
        link = {"type": 2, "style": 5, "label": (button or t.button)[:80], "url": str(payment.url)}
        return {"embeds": [embed], "components": [{"type": 1, "components": [link]}]}
    embed["fields"] = [
        {"name": "Amount", "value": f"```\n{payment.amount_coin} {ticker(payment)}\n```", "inline": False},
        {"name": "Address", "value": f"```\n{payment.address}\n```", "inline": False},
    ]
    if payment.qr_png_base64:
        embed["image"] = {"url": f"attachment://{QR_FILE}"}
    return {"embeds": [embed], "components": []}


def discord_message(payment: Payment, title: Optional[str] = None, button: Optional[str] = None, color: Optional[int] = None) -> Dict[str, Any]:
    """discord.py keyword arguments for send(), interaction.response.send_message() or followup.send():
    an embed, a link button view (card, hosted) and, for coin payments, the QR code file.

        await interaction.response.send_message(**discord_message(payment), ephemeral=True)

    Call it inside your bot's event loop (discord.py views need one)."""
    import discord

    payload = discord_payload(payment, title=title, button=button, color=color)
    out: Dict[str, Any] = {"embed": discord.Embed.from_dict(payload["embeds"][0])}
    for row in payload["components"]:
        view = discord.ui.View(timeout=None)
        for item in row["components"]:
            view.add_item(discord.ui.Button(style=discord.ButtonStyle.link, label=item["label"], url=item["url"]))
        out["view"] = view
    png = payment.qr_png
    if png:
        out["file"] = discord.File(io.BytesIO(png), filename=QR_FILE)
    return out


def discord_status(payment: Payment, color: Optional[int] = None) -> Dict[str, Any]:
    """Status of a payment as discord.py keyword arguments ({"embed": ...})."""
    import discord

    return {"embed": discord.Embed.from_dict(discord_status_payload(payment, color))}


def discord_status_payload(payment: Payment, color: Optional[int] = None) -> Dict[str, Any]:
    """Status of a payment as an API embed."""
    return {
        "title": texts(payment).title[:256],
        "description": status_line(payment),
        "color": 0x16A34A if payment.status == "paid" else (EMBED_COLOR if color is None else color),
        "footer": {"text": f"Payment {payment.id}"},
    }
