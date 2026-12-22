// End to end run against a running Encore server on testnet, with two fresh
// faucet funded accounts. It does what a merchant and a customer would do in
// the pages, and prints every transaction hash so the run can be checked.
//
//   npm start          (in one terminal)
//   npm run demo       (in another)
//
// `npm run demo -- usdc` does the same in testnet USDC. It buys a few USDC with
// faucet XLM on the testnet exchange, so nobody has to visit the Circle faucet.
import { Asset, Keypair, Operation, TransactionBuilder, rpc as Rpc } from '@stellar/stellar-sdk';

const BASE = process.env.ENCORE_URL || 'http://127.0.0.1:8930';
const CODE = (process.argv[2] || 'xlm').toUpperCase();
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
// The step all amounts below are multiples of, in base units: 1 XLM or 0.1 USDC.
const UNIT = CODE === 'USDC' ? 1_000_000n : 10_000_000n;
const show = (units) => `${Number(units) / 1e7} ${CODE}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (text) => console.log(`\n${text}`);

async function api(path, body) {
  const res = await fetch(BASE + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { again: data.again });
  return data;
}

const config = await api('/api/config');
const token = config.tokens.find((t) => t.code === CODE)?.id;
if (!token) throw new Error(`no token called ${CODE} here`);

async function act(keypair, action, args, tries = 3) {
  const { xdr } = await api('/api/build', { action, ...args });
  const tx = TransactionBuilder.fromXDR(xdr, config.passphrase);
  tx.sign(keypair);
  let done;
  try {
    done = await api('/api/submit', { xdr: tx.toXDR() });
  } catch (e) {
    // Others use the same contract. When they got in between, build and sign again.
    if (!e.again || tries <= 1) throw e;
    console.log(`  ${action}: ${e.message}`);
    return act(keypair, action, args, tries - 1);
  }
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

/** Sign and send plain Stellar operations, which the app itself never needs. */
async function classic(keypair, ...operations) {
  const account = await new Rpc.Server(config.rpc).getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, { fee: '1000', networkPassphrase: config.passphrase }).setTimeout(120);
  operations.forEach((o) => tx.addOperation(o));
  const built = tx.build();
  built.sign(keypair);
  return (await api('/api/submit', { xdr: built.toXDR() })).hash;
}

const merchant = Keypair.random();
const customer = Keypair.random();
const M = merchant.publicKey();
const C = customer.publicKey();

step('1. Two fresh testnet accounts from the faucet');
await Promise.all([fund(merchant), fund(customer)]);
console.log(`  merchant ${M}\n  customer ${C}`);

if (CODE === 'USDC') {
  step('   USDC: both accounts add the trustline, the customer buys 4 USDC with XLM');
  const trust = Operation.changeTrust({ asset: USDC });
  console.log(`  merchant trustline: ${await classic(merchant, trust)}`);
  console.log(`  customer trustline and purchase: ${await classic(customer, trust, Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(), sendMax: '500', destination: C, destAsset: USDC, destAmount: '4',
  }))}`);
}

step('2. The merchant opens a till');
const till = await act(merchant, 'open_till', { merchant: M });
console.log(`  till ${till}`);

step(`3. The customer subscribes: ${show(5n * UNIT)} every 20 seconds, 3 periods approved`);
const sub = await act(customer, 'subscribe', { payer: C, payee: M, token, cap: String(5n * UNIT), period: 20, periods: 3 });
console.log(`  mandate ${sub}, first charge taken at sign-up`);

step('4. The customer pays invoice 1001 with a plain transfer to its own address');
const invoice = await until('the till to be indexed', () => api(`/api/invoice?merchant=${M}&n=1001`).catch(() => null));
console.log(`  deposit address ${invoice.address}`);
await act(customer, 'pay_invoice', { from: C, merchant: M, token, invoice: '1001', amount: String(7n * UNIT) });
const paid = await until('the payment to be matched', async () => (await api(`/api/invoice?merchant=${M}&n=1001`)).payments[0]);
console.log(`  matched to invoice ${paid.invoice}: ${show(paid.amount)} from ${paid.from.slice(0, 8)}`);

step('5. The keeper collects the next two charges when they fall due');
const mine = async () => (await api(`/api/mandates?payer=${C}`)).find((m) => m.id === String(sub));
const charged = await until('three charges', async () => { const m = await mine(); return m.pulls >= 3 && m; }, 120);
console.log(`  ${charged.pulls} charges, ${show(charged.total)} collected, ${show(charged.reserved)} of the approval left`);

step('6. The approval is used up, so the next due charge is a miss, not a failure');
const missed = await until('a miss', async () => { const m = await mine(); return m.misses >= 1 && m; }, 120);
console.log(`  misses: ${missed.misses}, still ${missed.pulls} charges`);

step('7. The customer renews for one more period and the keeper collects again');
await act(customer, 'renew', { id: String(sub), periods: 1 });
const again = await until('a fourth charge', async () => { const m = await mine(); return m.pulls >= 4 && m; }, 120);
console.log(`  ${again.pulls} charges, misses back to ${again.misses}`);

step(`8. A budget: the merchant may draw up to ${show(2n * UNIT)} a day, in any amounts`);
const budget = await act(customer, 'budget', { payer: C, payee: M, token, cap: String(2n * UNIT), period: 86400, periods: 2 });
await act(merchant, 'draw', { id: String(budget), amount: String(UNIT) });
await act(merchant, 'draw', { id: String(budget), amount: String(UNIT) });
const refused = await act(merchant, 'draw', { id: String(budget), amount: '1' }).then(() => null, (e) => e.message);
if (!refused) throw new Error('a draw over the cap went through');
console.log(`  a third draw is refused: ${refused}`);

step('9. The customer cancels the subscription');
await act(customer, 'cancel', { id: String(sub), by: C });
console.log(`  active: ${(await mine()).active}`);

step('10. The till has forwarded the invoice payment to the merchant');
await until('the sweep', async () => (await api(`/api/balance?address=${till}&token=${token}`)).balance === '0');
console.log(`  left in the till: 0, merchant now holds ${show((await api(`/api/balance?address=${M}&token=${token}`)).balance)}`);

const stats = await api('/api/stats');
step(`Done. Contract ${config.mandate} now has ${stats.mandates} mandates and ${stats.charges} charges.`);
