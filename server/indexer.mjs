// Follows the chain and keeps a small local copy of what Encore needs to show:
// mandates, tills, invoice payments and a feed of recent activity.
//
// The chain is the record. This copy only exists because the RPC keeps about a
// week of events, and it can be rebuilt for that window by deleting the file.
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.mjs';
import { rpc, read, arg, native, patiently, symbolTopic, addressTopic } from './chain.mjs';
import { eventsBetween } from './events.mjs';

const FILE = join(config.dataDir, `index-${config.mandate.slice(0, 8)}.json`);
const FEED_LIMIT = 500;

export const state = load();

// `unswept` holds the tills to forward from, as till|token, with the time of the
// next try. It is kept in the file, so a restart does not forget a payment.
function load() {
  try {
    const s = JSON.parse(readFileSync(FILE));
    if (s.mandate === config.mandate) return s;
  } catch {}
  return { mandate: config.mandate, next: 0, mandates: {}, tills: {}, payments: [], feed: [], unswept: {} };
}

function persist() {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(FILE + '.tmp', JSON.stringify(state));
  renameSync(FILE + '.tmp', FILE);
}

const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));

/** All events matching `filters` in ledgers `from` to `to`. */
const events = (from, to, filters) => eventsBetween((request) => patiently(() => rpc.getEvents(request)), from, to, filters);

/** Read a mandate afresh, as it was at ledger `since` or later. */
export async function refreshMandate(id, since = 0) {
  state.mandates[id] = { id: String(id), ...plain(await read(config.mandate, 'get', [arg.u64(id)], since)) };
}

// What the two readers below find is returned, not stored, so a pass that fails
// half way leaves nothing behind that the next one would add a second time.

async function mandateEvents(from, to) {
  const touched = new Set();
  const tills = {};
  const entries = [];
  for (const e of await events(from, to, [{ type: 'contract', contractIds: [config.mandate] }])) {
    const [kind, subject, payee] = e.topic.map(native);
    const data = plain(native(e.value));
    const entry = { kind, at: e.ledgerClosedAt, ledger: e.ledger, tx: e.txHash };
    if (kind === 'till_opened') {
      tills[subject] = data.till;
      Object.assign(entry, { merchant: subject, till: data.till });
    } else {
      touched.add(String(subject));
      Object.assign(entry, { id: String(subject), payee, ...data });
    }
    entries.push(entry);
  }
  return { touched, tills, entries };
}

async function tillPayments(from, to, merchantOf) {
  const tills = Object.keys(merchantOf);
  const transfer = symbolTopic('transfer');
  const found = [];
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
      found.push({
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
  return found.sort((a, b) => a.ledger - b.ledger);
}

/** Newest first. Every till that took a payment is due for a sweep. */
function book(payments) {
  state.payments = [...payments].reverse().concat(state.payments).sort((a, b) => b.ledger - a.ledger);
  for (const p of payments) state.unswept[`${p.till}|${p.token}`] = 0;
}

// Passes and till lookups change the same record, so they run one at a time.
let running = Promise.resolve();
function queued(fn) {
  const mine = running.catch(() => {}).then(fn);
  running = mine;
  return mine;
}

/** One pass: read everything new since the last pass. */
export const sync = () => queued(pass);

async function pass() {
  const health = await patiently(() => rpc.getHealth());
  const latest = health.latestLedger;
  const from = firstLedger(health, state.next);
  if (from > latest) return;

  const { touched, tills, entries } = await mandateEvents(from, latest);
  const merchantOf = Object.fromEntries(Object.entries({ ...state.tills, ...tills }).map(([m, t]) => [t, m]));
  const paid = await tillPayments(from, latest, merchantOf);

  const count = Number(await read(config.mandate, 'count', [], latest));
  for (let id = 1; id <= count; id++) if (!state.mandates[id]) touched.add(String(id));
  // A few at a time: a first start may have hundreds to read.
  const ids = [...touched];
  for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map((id) => refreshMandate(id, latest)));

  Object.assign(state.tills, tills);
  book(paid);
  state.feed.unshift(...[...entries, ...paid.map((p) => ({ kind: 'invoice_paid', ...p }))].sort((a, b) => a.ledger - b.ledger).reverse());
  state.feed.length = Math.min(state.feed.length, FEED_LIMIT);
  state.next = latest + 1;
  state.syncedAt = new Date().toISOString();
  persist();
}

const firstLedger = (health, wanted) => Math.max(wanted, config.since, health.oldestLedger + 1);

/**
 * The merchant's till, or null. A till opened before the events this server can
 * still read is unknown to it but not to the contract, so ask there, and then
 * read the payments that till took while nobody here was looking.
 */
export async function findTill(merchant) {
  if (state.tills[merchant]) return state.tills[merchant];
  const till = await read(config.mandate, 'till_of', [arg.address(merchant)]);
  if (!till) return null;
  return queued(async () => {
    if (state.tills[merchant]) return till;
    const health = await patiently(() => rpc.getHealth());
    const from = firstLedger(health, 0);
    if (from < state.next) book(await tillPayments(from, state.next - 1, { [till]: merchant }));
    state.tills[merchant] = till;
    persist();
    return till;
  });
}

/**
 * A mandate as the pages get it. `approval_ends` is the approval's last ledger
 * as a unix time, a little rough. `needs_renewal` is true when the next charge
 * would find the approval used up or ended.
 */
export function withRenewal(m) {
  const now = Math.floor(Date.parse(state.syncedAt || new Date()) / 1000);
  const ends = now + (Number(m.approved_until) - state.next) * 5;
  const next = m.fixed ? Math.max(Number(m.mark), now) : now;
  return { ...m, approval_ends: String(ends), needs_renewal: m.active && (BigInt(m.reserved) < BigInt(m.cap) || ends < next) };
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
