# Encore

Subscriptions, spending budgets and checkout for Stellar tokens. No accounts, no custody.

Built for Stellar Hacks: Full Orbit, December 2026.

## What it does

Stellar moves stablecoins well, but it has no standard way to pay again. Every recurring payment today is either a
manual transfer each month or a service that holds the customer's money. Encore adds the missing piece as one small
contract:

- **Subscriptions.** A customer approves a fixed charge per period, once. The first charge is taken at sign-up, later
  ones when they fall due. Anyone may trigger a due charge and the contract only ever pays the merchant, so the
  schedule runs without a trusted server.
- **Budgets.** A payer lets a payee draw any amounts up to a cap per period. This is the same grant with a variable
  amount, and it is how a service or an AI agent gets a spending limit toward one counterparty that the owner can
  revoke.
- **Checkout.** A merchant opens a till, a tiny contract that only pays its owner. Every invoice gets its own deposit
  address on that till (a muxed contract address, CAP-84), so the customer pays with a plain transfer from any wallet
  and the payment is matched with no memo.

The money stays in the payer's own wallet until each charge. Either side can cancel at any time.

## Who it is for

Merchants and services that bill in USDC or another Stellar token and want recurring revenue without holding customer
funds, and their customers, who get one page that lists everything they have agreed to pay and a cancel button that
needs nobody's permission.

## Live on testnet

| | |
|---|---|
| Mandate contract | `CA7R4YHZOLHDNFAICAGWZWKHQNMVA5IG4GEYHE7AUFXLAHH6P3YHUO2P` |
| Till code (wasm hash) | `89d9cbc513a1c8911db2db7b2f2ad2030eb7b073cfb58b311d5c9d60c6e27f0b` |
| Tokens set up | XLM `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, USDC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |

`npm run demo` prints fresh transaction hashes for every step, so the claims below can be checked on any testnet
explorer rather than taken on trust.

## How to run

Needs Node 20 or newer. No keys, no environment variables, no build step.

```sh
npm install
npm start
```

Open http://127.0.0.1:8930. On first start the server makes a keeper key, funds it from the testnet faucet, and begins
following the contract.

Try it with nothing installed: press **Connect wallet** and pick **Demo wallet**. That creates a throwaway testnet key
in the browser and funds it from the faucet. Use one browser profile as the merchant and a private window as the
customer:

1. Merchant page: open your till, then make a subscription link (choose "Every minute" to watch it recur) and an
   invoice link.
2. Customer window: open the subscription link and subscribe. Open the invoice link and pay.
3. Watch the merchant page: the subscriber appears, the keeper collects the next charge a minute later, the invoice
   payment is matched and forwarded.
4. Customer window, My payments: renew, cancel, or grant a budget to the merchant's address. The merchant can then
   draw from it up to the cap.

Or run the whole flow from the command line against the running server:

```sh
npm run demo
```

`npm run walk` does the same through the pages in headless Chrome (needs `google-chrome` on the PATH) and saves
screenshots.

The demo creates two faucet funded accounts and walks through till, subscription, invoice, keeper charges, a missed charge,
renewal, a budget with a refused draw over the cap, and cancellation.

Freighter works in place of the demo wallet when it is set to testnet. To pay in USDC, the paying and the receiving
account each need a USDC trustline, and test USDC comes from https://faucet.circle.com (choose Stellar).

### Tests

```sh
cargo test          # contracts: 10 tests
npm test            # invoice address encoding
```

### Rebuilding and deploying the contracts

Needs Rust 1.91 or newer with the `wasm32v1-none` target and stellar-cli 30.

```sh
stellar contract build
stellar contract upload --wasm target/wasm32v1-none/release/till.wasm --source <key> --network testnet
stellar contract deploy --wasm target/wasm32v1-none/release/mandate.wasm --source <key> --network testnet \
  -- --till_wasm <hash printed by the upload>
```

Put the new contract id in `deployments.json`.

## How it works

```
contracts/mandate   the grant: create, charge, draw, renew, cancel, open_till
contracts/till      one merchant's deposit contract: owner, sweep
server/             Node, no framework: follows the chain, builds transactions, runs the keeper
public/             four static pages, no build step
scripts/demo.mjs    the end to end run
```

**The mandate.** `create` records payer, payee, token, cap and period, and in the same signature sets the payer's token
allowance to the contract for `cap x periods`. Each mandate tracks how much of that allowance it reserved, so two
mandates of one payer cannot spend each other's approval. `charge` (subscriptions) is open to anyone, pays exactly the
cap, at most once per period, and only to the payee. `draw` (budgets) needs the payee's signature and keeps the total
inside the period under the cap.

**No back billing.** If a charge cannot be collected it is recorded as a miss and the due date moves on. If nobody
triggers a charge for several periods, one charge is collected, not several.

**The keeper** is a convenience, not an authority. Its key can only call functions that are open to everyone, so a
stolen keeper key can pay fees and nothing else. It stops retrying a subscription after three misses in a row, and a
renewal starts it again.

**The server keeps no accounts and no database of record.** Payment links carry their own terms. Mandates are read from
the contract. Invoice payments are read from token transfer events. The server keeps a small cache file because the
RPC only holds about a week of events.

**The wallet only signs.** The server builds each transaction from a named action, the wallet shows and signs it, and
the server relays it. The server never sees a user key.

## Limits and what is not done

Said plainly, because a judge should not have to find these:

- **Testnet only.** The contracts are unaudited and have not been deployed to mainnet.
- **Renewal every 180 days at most.** Stellar caps how far ahead a token approval can run (about 180 days), so a
  subscription is approved for a number of charges and renewed by the customer when they run out. Encore shows
  "Needs renewal" on both sides. An account contract with a spending policy would remove this, and is the next step.
- **Invoice history is one week deep.** Invoice payments are read from events, and the public RPC keeps about seven
  days. Older payments stay in the server's cache file but cannot be rebuilt from the RPC alone.
- **Wallet support for invoice addresses.** Paying an invoice from the page works with the demo wallet and Freighter.
  Paying by scanning the QR code needs a wallet that can send to a W (muxed contract) address, which is new in
  Protocol 30, and most mobile wallets cannot yet.
- **Budgets are per payee.** A budget limits what one payee can draw. It is not a general agent wallet with a list of
  approved merchants, and it does not speak x402 or MPP.
- **No refunds flow, no proration, no price changes.** A merchant refunds with a normal transfer. A new price is a new
  mandate.
- **Invoice links are not secret.** A link carries the amount and label in the open and anyone holding it can pay it.
  Nothing private should go in a label.
- **The demo wallet is for testnet trials only.** It keeps a key in browser storage and is never offered on another
  network.

## License

MIT
