import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsBetween } from './events.mjs';

const cursor = (ledger, n) => `${(BigInt(ledger) << 32n) + BigInt(n)}-0`;
const at = (ledger, n) => ({ id: cursor(ledger, n), ledger });

/** An RPC that knows `all` events up to ledger `tip()`, like the real one. */
const node = (all, tip) => async ({ startLedger, cursor: after, limit }) => {
  const seen = all.filter((e) => e.ledger <= tip() && (after ? BigInt(e.id.split('-')[0]) > BigInt(after.split('-')[0]) : e.ledger >= startLedger));
  const events = seen.slice(0, limit);
  const end = cursor(tip(), 0xffffffff);
  return { events, cursor: events.length === limit ? events.at(-1).id : after && BigInt(after.split('-')[0]) > BigInt(end.split('-')[0]) ? after : end };
};
const never = () => assert.fail('should not wait');

test('reads on when a full page ends inside the last ledger', async () => {
  const all = Array.from({ length: 450 }, (_, i) => at(100, i + 1));
  const got = await eventsBetween(node(all, () => 100), 90, 100, [], never);
  assert.equal(got.length, 450);
  assert.equal(new Set(got.map((e) => e.id)).size, 450);
});

test('leaves events past the end for the next pass', async () => {
  const got = await eventsBetween(node([at(99, 1), at(101, 1)], () => 105), 90, 100, [], never);
  assert.deepEqual(got.map((e) => e.ledger), [99]);
});

test('waits for a node that is behind instead of skipping its ledgers', async () => {
  let tip = 97;
  const got = await eventsBetween(node([at(95, 1), at(99, 1)], () => tip), 90, 100, [], async () => { tip++; });
  assert.deepEqual(got.map((e) => e.ledger), [95, 99]);
});

test('gives up loudly when the node never catches up', async () => {
  await assert.rejects(eventsBetween(node([], () => 97), 90, 100, [], async () => {}), /behind/);
});
