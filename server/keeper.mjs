// The keeper collects subscription charges when they fall due and forwards
// invoice payments from a till to its merchant.
//
// Its key can do nothing else. `charge` and `sweep` are open to anyone, and
// the contracts decide where the money goes: to the payee of the mandate and
// to the owner of the till. A stolen keeper key can only pay for fees.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { rpc, call, read, arg, explain, patiently, sleep, Keypair } from './chain.mjs';
import { state, refreshMandate } from './indexer.mjs';

const GIVE_UP_AFTER = 3;
const SWEEP_AGAIN = 60_000;
let keypair;
const log = (...a) => console.log(new Date().toISOString(), 'keeper', ...a);

function loadKey() {
  if (config.keeperSecret) return Keypair.fromSecret(config.keeperSecret);
  const file = join(config.dataDir, 'keeper.secret');
  try {
    return Keypair.fromSecret(readFileSync(file, 'utf8').trim());
  } catch {}
  if (!config.friendbot) throw new Error('set ENCORE_KEEPER_SECRET: no faucet on this network to fund a new keeper');
  const fresh = Keypair.random();
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(file, fresh.secret() + '\n', { mode: 0o600 });
  log('made a new keeper key');
  return fresh;
}

/** Make sure the key has an account to pay fees from. Also after a testnet reset. */
async function funded() {
  const address = keypair.publicKey();
  try {
    await patiently(() => rpc.getAccount(address));
    return;
  } catch (e) {
    if (!/not found/i.test(e.message)) throw e;
    if (!config.friendbot) throw new Error(`the keeper account ${address} does not exist, fund it first`);
  }
  log('funding the key from the testnet faucet');
  const res = await fetch(`${config.friendbot}?addr=${address}`);
  if (!res.ok) throw new Error(`the faucet answered ${res.status}`);
}

export const keeperAddress = () => keypair?.publicKey() ?? null;

/** Charge every subscription that is due. One at a time: one key, one sequence. */
async function charges() {
  const now = Math.floor(Date.now() / 1000);
  // After three misses in a row the keeper stops paying fees for a payer who
  // cannot cover the charge. A renewal or one good charge starts it again.
  // Tokens it does not know are left alone: their code could be anything.
  const due = Object.values(state.mandates).filter((m) => m.fixed && m.active && m.misses < GIVE_UP_AFTER
    && Number(m.mark) <= now && config.tokens.some((t) => t.id === m.token));
  for (const m of due) {
    try {
      const { result, hash } = await call(keypair, config.mandate, 'charge', [arg.u64(m.id)]);
      log(`mandate ${m.id}: ${result ? 'charged' : 'missed, payer cannot cover it'} (${hash})`);
    } catch (e) {
      // "Not due yet" just means the ledger clock is behind ours. Next round.
      if (!/#4\b/.test(String(e.message))) log(`mandate ${m.id}: ${e.again ? 'the charge failed on chain, most likely another keeper was first' : explain(e)}`);
    }
    await refreshMandate(m.id).catch(() => {});
  }
}

/** Forward what the tills took. A till that cannot be swept now is tried again. */
async function sweeps() {
  for (const [key, after] of Object.entries(state.unswept)) {
    if (after > Date.now()) continue;
    const [till, token] = key.split('|');
    // Off the list first: a payment that lands meanwhile puts it back on.
    delete state.unswept[key];
    try {
      if ((await read(token, 'balance', [arg.address(till)])) <= 0n) continue;
      const { hash } = await call(keypair, till, 'sweep', [arg.address(token)]);
      log(`till ${till.slice(0, 8)}: forwarded to the merchant (${hash})`);
    } catch (e) {
      state.unswept[key] = Date.now() + SWEEP_AGAIN;
      log(`till ${till.slice(0, 8)}: sweep failed, will try again, ${explain(e)}`);
    }
  }
}

export function startKeeper() {
  keypair = loadKey();
  run();
}

async function run() {
  for (;;) {
    try { await funded(); break; } catch (e) { log(`not ready, will try again, ${explain(e)}`); await sleep(15_000); }
  }
  log('running as', keypair.publicKey());
  for (;;) {
    try { await charges(); await sweeps(); } catch (e) { log(explain(e)); }
    await sleep(config.pollMs);
  }
}
