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

// Transfers of XLM are many, and the RPC gives up on a request that takes too
// long, so tills are read in short steps. A till that is far behind catches up
// over several passes, so it never holds up the rest.
const STEP = 1000;
const CATCH_UP = 4;
let step = STEP;

export const state = upgrade(load());

function load() {
  try {
    const s = JSON.parse(readFileSync(FILE));
    if (s.mandate === config.mandate) return s;
  } catch {}
  return { mandate: config.mandate, next: 0, mandates: {}, tills: {}, payments: [], feed: [] };
}

/**
 * Fields that came later, for files written before them.
 * - `tillNext`: per till, the first ledger whose payments are not read yet.
 * - `stale`: mandates that changed and could not be read again yet.
 * - `unswept`: tills to forward from, as till|token, with the time of the next
 *   try. It is in the file so that a restart does not forget a payment.
 */
export function upgrade(s) {
  s.tillNext ??= Object.fromEntries(Object.values(s.tills).map((till) => [till, s.next]));
  s.stale ??= [];
  s.unswept ??= Object.fromEntries(s.payments.map((p) => [`${p.till}|${p.token}`, 0]));
  return s;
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

/** What happened to mandates and tills, stored only once all of it is read. */
async function readMandates(from, to) {
  const entries = [];
  const found = await events(from, to, [{ type: 'contract', contractIds: [config.mandate] }]);
  for (const e of found) {
    const [kind, subject, payee] = e.topic.map(native);
    const data = plain(native(e.value));
    const entry = { kind, at: e.ledgerClosedAt, ledger: e.ledger, tx: e.txHash };
    if (kind === 'till_opened') {
      state.tills[subject] = data.till;
      state.tillNext[data.till] = Math.max(state.tillNext[data.till] ?? 0, e.ledger);
      Object.assign(entry, { merchant: subject, till: data.till });
    } else {
      if (!state.stale.includes(String(subject))) state.stale.push(String(subject));
      Object.assign(entry, { id: String(subject), payee, ...data });
    }
    entries.push(entry);
  }
  show(entries);
}

/** Add to the feed, newest first. */
function show(entries) {
  state.feed = [...entries].reverse().concat(state.feed).sort((a, b) => b.ledger - a.ledger).slice(0, FEED_LIMIT);
}

/** Payments to at most five tills in ledgers `from` to `to`, all or nothing. */
async function readTills(tills, from, to) {
  const merchantOf = Object.fromEntries(Object.entries(state.tills).map(([m, t]) => [t, m]));
  const filters = tills.map((till) => ({
    type: 'contract',
    contractIds: config.tokens.map((t) => t.id),
    topics: [[symbolTopic('transfer'), '*', addressTopic(till), '*']],
  }));
  const paid = [];
  for (const e of await events(from, to, filters)) {
    const [, payer, till] = e.topic.map(native);
    if (e.ledger < state.tillNext[till]) continue; // read before, for a till further on than the others
    const value = plain(native(e.value));
    // A transfer to a per-invoice address reports a map with the invoice
    // number. A transfer to the bare till address reports only the amount.
    const muxed = typeof value === 'object' && value !== null;
    paid.push({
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
  paid.sort((a, b) => a.ledger - b.ledger);
  state.payments = [...paid].reverse().concat(state.payments).sort((a, b) => b.ledger - a.ledger);
  for (const p of paid) state.unswept[`${p.till}|${p.token}`] = 0;
  show(paid.map((p) => ({ kind: 'invoice_paid', ...p })));
  for (const till of tills) state.tillNext[till] = Math.max(state.tillNext[till], to + 1);
}

/** Tills whose unread stretch is longer (or not) than one step, newest first. */
const tillsBehind = (latest, far) => Object.keys(state.tillNext)
  .filter((t) => state.tillNext[t] <= latest && latest - state.tillNext[t] >= STEP === far)
  .sort((a, b) => state.tillNext[b] - state.tillNext[a]);

async function followTills(oldest, latest) {
  const next = async (tills) => {
    const from = Math.max(oldest, Math.min(...tills.map((t) => state.tillNext[t])));
    const to = Math.min(latest, from + step - 1);
    try {
      await readTills(tills, from, to);
      step = Math.min(STEP, step * 2);
    } catch (e) {
      step = Math.max(50, Math.floor(step / 2));
      throw e;
    }
  };
  for (let tills; (tills = tillsBehind(latest, false).slice(0, 5)).length; ) await next(tills);
  for (let i = 0, tills; i < CATCH_UP && (tills = tillsBehind(latest, true).slice(0, 5)).length; i++) await next(tills);
}

// Passes never overlap: they change the same record.
let running = Promise.resolve();
/** One pass: read everything new since the last pass. */
export const sync = () => (running = running.catch(() => {}).then(pass));

async function pass() {
  const health = await patiently(() => rpc.getHealth());
  const latest = health.latestLedger;
  const oldest = firstLedger(health, 0);
  const from = firstLedger(health, state.next);
  // Each part is stored as soon as it is complete. A part that fails is read
  // again by the next pass, and nothing is stored twice.
  try {
    if (from <= latest) {
      await readMandates(from, latest);
      state.next = latest + 1;
    }
    persist();
    const count = Number(await read(config.mandate, 'count', [], latest));
    for (let id = 1; id <= count; id++) if (!state.mandates[id] && !state.stale.includes(String(id))) state.stale.push(String(id));
    // A few at a time: a first start may have hundreds to read.
    while (state.stale.length) {
      const some = state.stale.slice(0, 5);
      await Promise.all(some.map((id) => refreshMandate(id, latest)));
      state.stale = state.stale.filter((id) => !some.includes(id));
    }
    state.syncedAt = new Date().toISOString();
    await followTills(oldest, latest);
  } finally {
    persist();
  }
}

const firstLedger = (health, wanted) => Math.max(wanted, config.since, health.oldestLedger + 1);

/**
 * The merchant's till, or null. A till opened before the events this server can
 * still read is unknown to it but not to the contract, so ask there. The next
 * passes then read the payments it took while nobody here was looking.
 */
export async function findTill(merchant) {
  if (state.tills[merchant]) return state.tills[merchant];
  const till = await read(config.mandate, 'till_of', [arg.address(merchant)]);
  if (!till) return null;
  state.tills[merchant] ??= till;
  state.tillNext[till] ??= 0;
  return till;
}

/**
 * A mandate as the pages get it. `approval_ends` is the approval's last ledger
 * as a unix time, a little rough. `needs_renewal` is true when the next charge
 * would find the approval used up or ended.
 */
export function withRenewal(m) {
  const now = Math.floor(Date.parse(state.syncedAt || new Date()) / 1000);
  const ends = now + (Number(m.approved_until ?? state.next) - state.next) * 5;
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
