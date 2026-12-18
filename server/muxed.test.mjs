import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceAddress, parseInvoiceAddress } from './muxed.mjs';

// This pair was paid on testnet: the token event reported to_muxed_id 4242.
const TILL = 'CALPZPNSEOYSKCSTR4CZGULLWM7TI3L2IALM75DGYBIHD4QJLSSXU73H';
const INVOICE_4242 = 'WALPZPNSEOYSKCSTR4CZGULLWM7TI3L2IALM75DGYBIHD4QJLSSXUAAAAAAAAAAQSIHXC';

test('builds the address that testnet accepted', () => {
  assert.equal(invoiceAddress(TILL, 4242), INVOICE_4242);
});

test('round trips, including the largest number', () => {
  for (const n of ['0', '1', '4242', '18446744073709551615']) {
    assert.deepEqual(parseInvoiceAddress(invoiceAddress(TILL, n)), { till: TILL, number: n });
  }
});

test('refuses damaged or wrong input', () => {
  assert.throws(() => parseInvoiceAddress(INVOICE_4242.replace('WALPZ', 'WALPY')), /checksum/);
  assert.throws(() => parseInvoiceAddress(TILL), /wrong kind/);
  assert.throws(() => invoiceAddress(TILL, -1), /out of range/);
  assert.throws(() => invoiceAddress(TILL, 2n ** 64n), /out of range/);
});
