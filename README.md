<img src="public/mark.svg" width="72" height="72" alt="Encore logo">

# Encore

Subscriptions, spending budgets and checkout for Stellar tokens. No accounts, no custody.

Built for Stellar Hacks: Full Orbit, December 2026.

## What it does

A merchant sends a link. The customer approves a recurring charge once, and each later charge comes from the customer's
own wallet when it is due, never more than was agreed. The customer can cancel at any time.

- **Subscriptions.** A fixed charge per period, approved once for a number of charges. The first charge is taken at
  sign-up, later ones when they fall due. Anyone may trigger a due charge and the contract only ever pays the merchant,
  so the schedule does not depend on a trusted server.
- **Checkout.** A merchant opens a till, a small contract that only pays its owner. Every invoice gets its own deposit
  address on that till (a muxed contract address, CAP-84, starting with W), so the customer pays with a plain token
  transfer, from any wallet that can send to a W address, and the payment is matched to its invoice with no memo.
- **Budgets.** A payer lets a payee draw any amounts up to a cap per period. This is the same grant with a variable
  amount. It gives a service or an AI agent a spending limit toward one counterparty that the owner can cancel.

## Who it is for

Merchants and services that bill in USDC, XLM or another Stellar token and want recurring revenue without holding
customer funds. Their customers get one page that lists everything they have agreed to pay, with a cancel button that
needs nobody's permission.

## What is new compared with a plain checkout

A plain checkout takes one payment and is done. A Stellar token does have an approval (allowance), but an approval is
only a total and an end date: whoever holds it can take everything at once. It has no amount per period, no schedule and
no way to say "only to this merchant". Account contracts with spending policies can add such limits, for people who use
one. Encore adds them for an ordinary Stellar account.

| | Plain checkout | Encore |
|---|---|---|
| Second payment | The customer comes back and signs again | Collected when due, inside the approval |
| Limit | One payment at a time | An amount per period, a number of charges, one merchant |
| Matching a payment to its invoice | A memo the customer must not forget | The deposit address itself |
| Stopping | Nothing to stop | The customer cancels with one transaction, nobody has to agree |

## Live on testnet

| | |
|---|---|
| Mandate contract | [`CCXPGY5GJIFWBMZT74TABGW3FGVRM32342I2Q35CJJTJQITYWP2PQCDK`](https://stellar.expert/explorer/testnet/contract/CCXPGY5GJIFWBMZT74TABGW3FGVRM32342I2Q35CJJTJQITYWP2PQCDK) |
| Till code (wasm hash) | `89d9cbc513a1c8911db2db7b2f2ad2030eb7b073cfb58b311d5c9d60c6e27f0b` |
| XLM token contract | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| USDC token contract | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

Each merchant's till is its own contract, made from the till code above. The pages link every transaction to
stellar.expert, and `npm run demo` prints the hash of each step, so nothing here has to be taken on trust.

## How to run

Live on Stellar testnet: https://encore.gatahub.zone (nothing to install). To run it yourself:

Needs Node 20 or newer. No keys, no environment variables, no build step.

```sh
npm install && npm start
```

Open http://127.0.0.1:8930. On first start the server makes a keeper key, funds it from the testnet faucet, and begins
following the contract. Set `ENCORE_PORT` to use another port.

### Try it in the browser

Nothing to install. A demo wallet is a throwaway testnet key made in the browser and funded by the faucet. There are two,
so one browser can play both sides, each in its own tab.

1. **Merchant** page: press **Connect wallet** and pick **Demo wallet 1**. Enter an amount, leave "Every minute", press
   **Make link**, then **Open the link**. It opens in a new tab.
2. In the new tab press **Switch to Demo wallet 2**, then **Subscribe**. The first charge is taken at once and **My
   payments** opens.
3. Wait a minute. The next charge is collected and both tabs show it.
4. Back in the merchant tab: press **Open my till**, make an invoice link, open it, switch to Demo wallet 2 and press
   **Pay from connected wallet**. The ticket turns to "Paid", and the payment is forwarded to the merchant.
5. **My payments**, as Demo wallet 2: approve more charges, cancel, or grant a budget to the merchant's address
   (**Copy my address** on the merchant page). The merchant can then draw from it up to the cap.

### Or from the command line

With the server running, in a second terminal:

```sh
npm run demo            # in test XLM
npm run demo -- usdc    # the same in testnet USDC
```

It makes two faucet funded accounts and goes through till, subscription, invoice, keeper charges, a missed charge, a
renewal, a budget with a refused draw over the cap, and cancellation.

`npm run walk` goes through the pages in headless Chrome (needs `google-chrome` on the PATH), prints PASS or FAIL, and
saves screenshots in the system's temporary folder under `encore-shots`.

### Freighter and USDC

Freighter can be picked in place of a demo wallet when it is set to testnet (see the limits below). To pay in USDC, the
paying and the receiving account each need a USDC trustline. The demo wallets have none, so the pages use XLM with them.
Test USDC comes from https://faucet.circle.com (choose Stellar).

### Tests

```sh
npm test      # server, needs no Rust
cargo test    # contracts, works on a clean clone, the built till is included for it
```

### Rebuilding and deploying the contracts

Needs Rust 1.91 or newer with the `wasm32v1-none` target and stellar-cli 30.

```sh
stellar contract build
stellar contract upload --wasm target/wasm32v1-none/release/till.wasm --source <key> --network testnet
stellar contract deploy --wasm target/wasm32v1-none/release/mandate.wasm --source <key> --network testnet \
  -- --till_wasm <hash printed by the upload>
```

Put the new contract id in `deployments.json`, and the ledger it was deployed in as `since`.

## How it works

```
contracts/mandate   the grant: create, charge, draw, renew, cancel, open_till
contracts/till      one merchant's deposit contract: owner, sweep
server/             Node, no framework: follows the chain, builds transactions, runs the keeper
public/             four static pages, no build step
scripts/            demo.mjs, the end to end run, and walk.mjs, the same in a browser
```

**The mandate.** `create` records payer, payee, token, cap and period, and in the same signature sets the payer's token
allowance to the contract for `cap x periods`. A sign-up whose first charge cannot be paid is refused as a whole. Each
mandate tracks how much of that allowance it reserved, so two mandates of one payer cannot spend each other's approval.
`charge` (subscriptions) is open to anyone, pays exactly the cap, at most once per period, and only to the payee. `draw`
(budgets) needs the payee's signature and keeps the total inside the period under the cap.

**No back billing.** If a charge cannot be collected it is recorded as a miss and the due date moves on. If nobody
triggers a charge for several periods, one charge is collected, not several.

**The keeper** is a convenience, not an authority. Its key can only call functions that are open to everyone, so a
stolen keeper key can pay fees and nothing else. It stops retrying a subscription after three misses in a row, and a
renewal starts it again. Every running copy of Encore on testnet follows the same contract, so a due charge may be
collected by another copy's keeper. That is the point: anyone can trigger it, and the money goes to the same place.

**The server keeps no accounts and no database of record.** Payment links carry their own terms. Mandates are read from
the contract. Invoice payments are read from token transfer events. The server keeps a small cache file because the
RPC only holds about a week of events.

**The wallet only signs.** The server builds each transaction from a named action, the wallet shows and signs it, and
the server relays it. The server never sees a user key.

## Limits and what is not done

Said plainly, because a judge should not have to find these:

- **Testnet only.** The contracts are unaudited and have not been deployed to mainnet.
- **Renewal at least every 170 days.** Stellar caps how far ahead a token approval can run (about 173 days), so a
  subscription is approved for a number of charges and renewed by the customer when they run out. The pages only offer
  counts that fit in 170 days: a monthly plan is approved for 5 charges at most, and yearly plans are not offered. Encore
  shows "Needs renewal" on both sides. An account contract with a spending policy would remove this, and is the next
  step.
- **Invoice history is one week deep.** Invoice payments are read from events, and the public RPC keeps about seven
  days. Older payments stay in the server's cache file but cannot be rebuilt from the RPC alone.
- **Wallet support for invoice addresses.** Paying an invoice from the page works with the demo wallets.
  Paying by scanning the QR code needs a wallet that can send to a W (muxed contract) address, which is new in
  Protocol 30, and most mobile wallets cannot yet.
- **Budgets are per payee.** A budget limits what one payee can draw. It is not a general agent wallet with a list of
  approved merchants, and it does not speak x402 or MPP.
- **Freighter is connected but not yet tested end to end.** The pages call its published API. The runs behind this README
  used the demo wallets.
- **No refunds flow, no proration, no price changes.** A merchant refunds with a normal transfer. A new price is a new
  mandate.
- **Labels on links are not checked.** Anyone can write a link with any name on it. The pay page says so and shows the
  full merchant address.
- **No reminders.** Nobody gets an email or a push message before a charge or when a renewal is due. The pages show it.
- **Invoice links are not secret.** A link carries the amount and label in the open and anyone holding it can pay it.
  Nothing private should go in a label.
- **The demo wallets are for testnet trials only.** They keep a key in browser storage and are never offered on another
  network.

## License

MIT
