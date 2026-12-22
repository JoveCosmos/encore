import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, Keypair, StrKey, nativeToScVal } from '@stellar/stellar-sdk';

// The indexer against a made-up chain, starting from a file written by the first
// version, which had no `tillNext`, `stale` or `unswept`.
const contract = (n) => StrKey.encodeContract(Buffer.alloc(32, n));
const [MANDATE, TILL_A, TILL_B] = [contract(1), contract(2), contract(3)];
const [A, B, PAYER] = [1, 2, 3].map(() => Keypair.random().publicKey());
const dir = mkdtempSync(join(tmpdir(), 'encore-test-'));
const file = join(dir, `index-${MANDATE.slice(0, 8)}.json`);
Object.assign(process.env, { ENCORE_DATA: dir, ENCORE_MANDATE: MANDATE });
writeFileSync(file, JSON.stringify({
  mandate: MANDATE, next: 100, mandates: {}, tills: { [A]: TILL_A }, feed: [],
  payments: [{ till: TILL_A, merchant: A, invoice: '1', amount: '5', token: 'x', from: PAYER, ledger: 90, tx: 'old' }],
}));
const { config } = await import('./config.mjs');
const { rpc } = await import('./chain.mjs');
const { state, sync } = await import('./indexer.mjs');

const sym = (s) => nativeToScVal(s, { type: 'symbol' });
const address = (a) => Address.fromString(a).toScVal();
const opened = (ledger, merchant, till) => ({ contractId: MANDATE, ledger, txHash: `open${ledger}`, topic: [sym('till_opened'), address(merchant)], value: nativeToScVal({ till: Address.fromString(till) }) });
const paid = (ledger, till) => ({ contractId: config.tokens[0].id, ledger, txHash: `pay${ledger}`, topic: [sym('transfer'), address(PAYER), address(till), nativeToScVal('native')], value: nativeToScVal(7n, { type: 'i128' }) });
const chain = [paid(90, TILL_A), opened(3000, B, TILL_B), paid(3001, TILL_B), paid(4000, TILL_A), paid(4999, TILL_B)];

const LATEST = 5000;
let broken = true;
const widest = { tills: 0 };
rpc.getHealth = async () => ({ latestLedger: LATEST, oldestLedger: 10 });
rpc.simulateTransaction = async () => ({ latestLedger: LATEST, result: { retval: nativeToScVal(0n, { type: 'u64' }) } });
rpc.getEvents = async ({ startLedger, endLedger, filters }) => {
  const wanted = filters.flatMap((f) => f.contractIds);
  if (!wanted.includes(MANDATE)) {
    widest.tills = Math.max(widest.tills, endLedger - startLedger);
    if (broken) throw new Error('the RPC gave up');
  }
  return { cursor: `${(BigInt(endLedger - 1) << 32n) + 1n}-0`, events: chain.filter((e) => wanted.includes(e.contractId) && e.ledger >= startLedger && e.ledger < endLedger) };
};

test('a pass that fails half way adds nothing twice, and nothing is lost', async () => {
  for (let i = 0; i < 3; i++) await assert.rejects(sync(), /gave up/);
  assert.equal(state.feed.length, 1); // the till that opened, once
  assert.equal(state.next, LATEST + 1);

  broken = false;
  for (let i = 0; i < 5; i++) await sync();
  assert.deepEqual(state.payments.map((p) => p.tx), ['pay4999', 'pay4000', 'pay3001', 'old']);
  assert.deepEqual(state.feed.map((f) => f.tx), ['pay4999', 'pay4000', 'pay3001', 'open3000']);
  assert.ok(Object.values(state.tillNext).every((n) => n === LATEST + 1));
});

test('tills are read in steps of 1,000 ledgers at most', () => assert.ok(widest.tills > 0 && widest.tills <= 1000));

test('tills to forward from are kept in the file', () => {
  const { unswept } = JSON.parse(readFileSync(file));
  for (const till of [TILL_A, TILL_B]) assert.equal(unswept[`${till}|${config.tokens[0].id}`], 0);
  rmSync(dir, { recursive: true });
});
