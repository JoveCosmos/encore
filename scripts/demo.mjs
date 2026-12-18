// End to end run against a running Encore server on testnet, with two fresh
// faucet funded accounts. It does what a merchant and a customer would do in
// the pages, and prints every transaction hash so the run can be checked.
//
//   npm start          (in one terminal)
//   npm run demo       (in another)
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';

const BASE = process.env.ENCORE_URL || 'http://127.0.0.1:8930';
const XLM = 10_000_000n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (text) => console.log(`\n${text}`);

async function api(path, body) {
  const res = await fetch(BASE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const config = await api('/api/config');
const token = config.tokens.find((t) => t.code === 'XLM').id;

async function act(keypair, action, args) {
  const { xdr } = await api('/api/build', { action, ...args });
  const tx = TransactionBuilder.fromXDR(xdr, config.passphrase);
  tx.sign(keypair);
  const done = await api('/api/submit', { xdr: tx.toXDR() });
  console.log(`  ${action}: ${done.hash}`);
  return done.result;
}

async function until(what, check, seconds = 90) {
  for (let i = 0; i < seconds; i += 3) {
    const value = await check();
    if (value) return value;
    await sleep(3000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function fund(keypair) {
  const res = await fetch(`${config.friendbot}?addr=${keypair.publicKey()}`);
  if (!res.ok) throw new Error(`faucet answered ${res.status}`);
}

const merchant = Keypair.random();
const customer = Keypair.random();
const M = merchant.publicKey();
const C = customer.publicKey();

step('1. Two fresh testnet accounts from the faucet');
await Promise.all([fund(merchant), fund(customer)]);
console.log(`  merchant ${M}\n  customer ${C}`);

step('2. The merchant opens a till');
const till = await act(merchant, 'open_till', { merchant: M });
console.log(`  till ${till}`);

step('3. The customer subscribes: 5 XLM every 20 seconds, 3 periods approved');
const sub = await act(customer, 'subscribe', { payer: C, payee: M, token, cap: String(5n * XLM), period: 20, periods: 3 });
console.log(`  mandate ${sub}, first charge taken at sign-up`);

step('4. The customer pays invoice 1001 with a plain transfer to its own address');
const invoice = await until('the till to be indexed', () => api(`/api/invoice?merchant=${M}&n=1001`).catch(() => null));
console.log(`  deposit address ${invoice.address}`);
await act(customer, 'pay_invoice', { from: C, merchant: M, token, invoice: '1001', amount: String(7n * XLM) });
const paid = await until('the payment to be matched', async () => (await api(`/api/invoice?merchant=${M}&n=1001`)).payments[0]);
console.log(`  matched to invoice ${paid.invoice}: ${BigInt(paid.amount) / XLM} XLM from ${paid.from.slice(0, 8)}`);

step('5. The keeper collects the next two charges when they fall due');
const mine = async () => (await api(`/api/mandates?payer=${C}`)).find((m) => m.id === String(sub));
const charged = await until('three charges', async () => { const m = await mine(); return m.pulls >= 3 && m; }, 120);
console.log(`  ${charged.pulls} charges, ${BigInt(charged.total) / XLM} XLM collected, ${BigInt(charged.reserved) / XLM} XLM of the approval left`);

step('6. The approval is used up, so the next due charge is a miss, not a failure');
const missed = await until('a miss', async () => { const m = await mine(); return m.misses >= 1 && m; }, 120);
console.log(`  misses: ${missed.misses}, still ${missed.pulls} charges`);

step('7. The customer renews for one more period and the keeper collects again');
await act(customer, 'renew', { id: String(sub), periods: 1 });
const again = await until('a fourth charge', async () => { const m = await mine(); return m.pulls >= 4 && m; }, 120);
console.log(`  ${again.pulls} charges, misses back to ${again.misses}`);

step('8. A budget: the merchant may draw up to 2 XLM a day, in any amounts');
const budget = await act(customer, 'budget', { payer: C, payee: M, token, cap: String(2n * XLM), period: 86400, periods: 2 });
await act(merchant, 'draw', { id: String(budget), amount: String(XLM) });
await act(merchant, 'draw', { id: String(budget), amount: String(XLM) });
try {
  await act(merchant, 'draw', { id: String(budget), amount: '1' });
  throw new Error('a draw over the cap went through');
} catch (e) {
  console.log(`  a third draw is refused: ${e.message}`);
}

step('9. The customer cancels the subscription');
await act(customer, 'cancel', { id: String(sub), by: C });
console.log(`  active: ${(await mine()).active}`);

const stats = await api('/api/stats');
step(`Done. Contract ${config.mandate} now has ${stats.mandates} mandates and ${stats.charges} charges.`);
