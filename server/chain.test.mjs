import test from 'node:test';
import assert from 'node:assert/strict';
import { explain, saidNo, patiently } from './chain.mjs';

const no = (code, method) => Object.assign(new Error(`HostError: Error(Contract, #${code})`), { method });

test('tells our error numbers from those of the token', () => {
  assert.match(explain(no(5, 'draw')), /over the cap/);
  assert.match(explain(no(9, 'open_till')), /already has a till/);
  assert.match(explain(no(9, 'draw')), /no longer approves/);
  assert.match(explain(no(6, 'cancel')), /Only the payer or the payee/);
  assert.match(explain(no(6, 'transfer')), /does not exist/);
  assert.match(explain(no(10, 'create')), /balance/);
  assert.match(explain(no(13, 'create')), /trustline/);
  assert.ok(saidNo(no(13)) && !saidNo(new Error('socket hang up')));
});

test('tries again when the RPC is busy, and only then', async () => {
  let calls = 0;
  const busy = async () => { if (++calls < 2) throw new Error('[-32001] request exceeded processing limit threshold'); return 'ok'; };
  assert.equal(await patiently(busy), 'ok');
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(patiently(async () => { calls++; throw new Error('Account not found'); }));
  assert.equal(calls, 1);
});
