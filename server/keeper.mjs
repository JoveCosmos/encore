// The keeper collects subscription charges when they fall due and forwards
// invoice payments from a till to its merchant.
//
// Its key can do nothing else. `charge` and `sweep` are open to anyone, and
// the contracts decide where the money goes: to the payee of the mandate and
// to the owner of the till. A stolen keeper key can only pay for fees.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { rpc, call, arg, explain, Keypair } from './chain.mjs';
import { state, onPayment, refreshMandate } from './indexer.mjs';

const GIVE_UP_AFTER = 3;
let keypair;
let busy = false;
const log = (...a) => console.log(new Date().toISOString(), 'keeper', ...a);

async function loadKey() {
  if (config.keeperSecret) return Keypair.fromSecret(config.keeperSecret);
  const file = join(config.dataDir, 'keeper.secret');
  try {
    return Keypair.fromSecret(readFileSync(file, 'utf8').trim());
  } catch {}
  if (!config.friendbot) throw new Error('set ENCORE_KEEPER_SECRET: no faucet on this network to fund a new keeper');
  const fresh = Keypair.random();
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(file, fresh.secret() + '\n', { mode: 0o600 });
  log('made a new keeper key, funding it from the testnet faucet');
  const funded = await fetch(`${config.friendbot}?addr=${fresh.publicKey()}`);
  if (!funded.ok) throw new Error(`the faucet answered ${funded.status}`);
  return fresh;
}

export const keeperAddress = () => keypair?.publicKey() ?? null;

/** Charge every subscription that is due. One at a time: one key, one sequence. */
async function round() {
  if (busy) return;
  busy = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    // After three misses in a row the keeper stops paying fees for a payer who
    // cannot cover the charge. A renewal or one good charge starts it again.
    const due = Object.values(state.mandates).filter((m) => m.fixed && m.active && m.misses < GIVE_UP_AFTER && Number(m.mark) <= now);
    for (const m of due) {
      try {
        const { result, hash } = await call(keypair, config.mandate, 'charge', [arg.u64(m.id)]);
        log(`mandate ${m.id}: ${result ? 'charged' : 'missed, payer cannot cover it'} (${hash})`);
      } catch (e) {
        // "Not due yet" just means the ledger clock is behind ours. Next round.
        if (!/#4\b/.test(String(e.message))) log(`mandate ${m.id}: ${explain(e)}`);
      }
      await refreshMandate(m.id).catch(() => {});
    }
  } finally {
    busy = false;
  }
}

const sweeps = [];
async function drainSweeps() {
  if (busy || !sweeps.length) return;
  busy = true;
  try {
    while (sweeps.length) {
      const p = sweeps.shift();
      try {
        const { hash } = await call(keypair, p.till, 'sweep', [arg.address(p.token)]);
        log(`till ${p.till.slice(0, 8)}: forwarded to the merchant (${hash})`);
      } catch (e) {
        log(`till ${p.till.slice(0, 8)}: sweep failed, ${explain(e)}`);
      }
    }
  } finally {
    busy = false;
  }
}

export async function startKeeper() {
  keypair = await loadKey();
  await rpc.getAccount(keypair.publicKey()); // fail early if it is not funded
  log('running as', keypair.publicKey());
  onPayment((p) => sweeps.push(p));
  setInterval(() => round().then(drainSweeps).catch((e) => log(explain(e))), config.pollMs);
}
