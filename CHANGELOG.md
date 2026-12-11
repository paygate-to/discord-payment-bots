# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). The Node.js and Python packages share version numbers.

## [1.0.0] - 2026-12-11

### Added
- `paygate-discord` for Node.js (npm) and Python (PyPI).
- Card payments (hosted provider list or one provider), hosted multi-coin payments and coin payments
  with QR code, amount and address.
- Callback server (`listen()` / `start_server()`) and handlers for existing web servers: PayGate.to's
  signature and a per-payment token are verified, each transaction is credited once (also when repeats
  arrive together), and the amount is judged: 60% of the USD price for cards, 99% of the price for
  crypto valued at the paid coin's current price, with a 3-hour rate lock on quoted coin amounts.
- Events: `paid`, `underpaid`, `pending`, `transaction`.
- Stores: in memory, a JSON file, or your own.
- Discord messages: embeds with link buttons, QR code attachment; discord.js payloads and discord.py
  objects. Example bots with slash commands for both.
