// Follows the chain and keeps a small local copy of what Encore needs to show:
// mandates, tills, invoice payments and a feed of recent activity.
//
// The chain is the record. This copy only exists because the RPC keeps about a
// week of events, and it can be rebuilt for that window by deleting the file.
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { rpc, read, arg, native, symbolTopic, addressTopic } from './chain.mjs';

const FILE = join(config.dataDir, `index-${config.mandate.slice(0, 8)}.json`);
const FEED_LIMIT = 500;

export const state = load();
const listeners = new Set();
/** Run `fn(payment)` for every new invoice payment. */
export const onPayment = (fn) => listeners.add(fn);

function load() {
  try {
    const s = JSON.parse(readFileSync(FILE));
    if (s.mandate === config.mandate) return s;
  } catch {}
  return { mandate: config.mandate, next: 0, mandates: {}, tills: {}, payments: [], feed: [] };
}

function persist() {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(FILE + '.tmp', JSON.stringify(state));
  renameSync(FILE + '.tmp', FILE);
}

const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));

/**
 * All events matching `filters` in ledgers `from` to `to`.
 *
 * The RPC scans a bounded span of ledgers per request (10,000 on the public
 * testnet RPC) and answers with a cursor even when it found nothing, so the
 * loop runs until the cursor has passed `to`, not until a page comes back
 * short. Events past `to` are left for the next pass, which starts there.
 */
async function events(from, to, filters) {
  const out = [];
  let request = { startLedger: from, filters, limit: 200 };
  for (;;) {
    const page = await rpc.getEvents(request);
    out.push(...page.events.filter((e) => e.ledger <= to));
    const reached = Number(BigInt(page.cursor.split('-')[0]) >> 32n);
    if (reached >= to || page.cursor === request.cursor) return out;
    request = { cursor: page.cursor, filters, limit: 200 };
  }
}

export async function refreshMandate(id) {
  state.mandates[id] = { id: String(id), ...plain(await read(config.mandate, 'get', [arg.u64(id)])) };
}

async function mandateEvents(from, to) {
  const touched = new Set();
  for (const e of await events(from, to, [{ type: 'contract', contractIds: [config.mandate] }])) {
    const [kind, subject, payee] = e.topic.map(native);
    const data = plain(native(e.value));
    const entry = { kind, at: e.ledgerClosedAt, ledger: e.ledger, tx: e.txHash };
    if (kind === 'till_opened') {
      state.tills[subject] = data.till;
      Object.assign(entry, { merchant: subject, till: data.till });
    } else {
      touched.add(String(subject));
      Object.assign(entry, { id: String(subject), payee, ...data });
    }
    state.feed.unshift(entry);
  }
  state.feed.length = Math.min(state.feed.length, FEED_LIMIT);
  return touched;
}

async function tillPayments(from, to) {
  const merchantOf = Object.fromEntries(Object.entries(state.tills).map(([m, t]) => [t, m]));
  const tills = Object.keys(merchantOf);
  const transfer = symbolTopic('transfer');
  const fresh = [];
  // The RPC takes five filters per request, one till each.
  for (let i = 0; i < tills.length; i += 5) {
    const filters = tills.slice(i, i + 5).map((till) => ({
      type: 'contract',
      contractIds: config.tokens.map((t) => t.id),
      topics: [[transfer, '*', addressTopic(till), '*']],
    }));
    for (const e of await events(from, to, filters)) {
      const [, payer, till] = e.topic.map(native);
      const value = plain(native(e.value));
      // A transfer to a per-invoice address reports a map with the invoice
      // number. A transfer to the bare till address reports only the amount.
      const muxed = typeof value === 'object' && value !== null;
      fresh.push({
        till,
        merchant: merchantOf[till],
        invoice: muxed && value.to_muxed_id !== undefined ? String(value.to_muxed_id) : null,
        amount: muxed ? value.amount : value,
        token: typeof e.contractId === 'string' ? e.contractId : e.contractId.contractId(),
        from: payer,
        at: e.ledgerClosedAt,
        ledger: e.ledger,
        tx: e.txHash,
      });
    }
  }
  fresh.sort((a, b) => a.ledger - b.ledger);
  for (const p of fresh) {
    state.payments.unshift(p);
    state.feed.unshift({ kind: 'invoice_paid', ...p });
  }
  return fresh;
}

/** One pass: read everything new since the last pass. Passes never overlap. */
let running = Promise.resolve();
export function sync() {
  running = running.catch(() => {}).then(pass);
  return running;
}

async function pass() {
  const health = await rpc.getHealth();
  const latest = health.latestLedger;
  const from = Math.max(state.next, health.oldestLedger + 1);
  if (from > latest) return;

  const touched = await mandateEvents(from, latest);
  const fresh = await tillPayments(from, latest);

  const count = Number(await read(config.mandate, 'count'));
  for (let id = 1; id <= count; id++) if (!state.mandates[id]) touched.add(String(id));
  await Promise.all([...touched].map(refreshMandate));

  state.next = latest + 1;
  state.syncedAt = new Date().toISOString();
  persist();
  for (const p of fresh) for (const fn of listeners) fn(p);
}

export function stats() {
  const all = Object.values(state.mandates);
  const byToken = {};
  for (const m of all) byToken[m.token] = (BigInt(byToken[m.token] || 0) + BigInt(m.total)).toString();
  return {
    mandates: all.length,
    active: all.filter((m) => m.active).length,
    subscriptions: all.filter((m) => m.fixed).length,
    budgets: all.filter((m) => !m.fixed).length,
    charges: all.reduce((n, m) => n + m.pulls, 0),
    pastDue: all.filter((m) => m.active && m.misses > 0).length,
    tills: Object.keys(state.tills).length,
    invoicesPaid: state.payments.length,
    collected: byToken,
    syncedAt: state.syncedAt || null,
  };
}
