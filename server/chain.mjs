// Everything that talks to the Stellar RPC: reads, transaction building, sending.
import * as S from '@stellar/stellar-sdk';
import { config } from './config.mjs';

export const rpc = new S.rpc.Server(config.rpc, { allowHttp: config.rpc.startsWith('http://') });

/** A request that is wrong, as opposed to one that went wrong. */
export class Refused extends Error {}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The public RPC sheds load with these. They pass, so reads are tried again.
const PASSING = /-32001|processing limit|status code (429|50[234])|ECONN|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|timeout/i;
export async function patiently(fn, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !PASSING.test(`${e?.code} ${e?.message}`)) throw e;
      await sleep(500 * 2 ** i);
    }
  }
}

const ERRORS = {
  1: 'No such mandate.',
  2: 'These terms are not valid.',
  3: 'This mandate has been cancelled.',
  4: 'No charge is due yet.',
  5: 'That is over the cap for this period.',
  6: 'Only the payer or the payee can do this.',
  7: 'Wrong kind of mandate for this action.',
  8: 'The approved amount is used up. The payer needs to renew.',
  9: 'This merchant already has a till.',
};
// The token contract numbers its errors too, and they reach us through ours.
const TOKEN_ERRORS = {
  6: 'The account does not exist on the network yet. Fund it first.',
  9: 'The payer no longer approves this much on the token. The payer needs to renew.',
  10: 'The balance does not cover this.',
  11: 'The issuer has frozen this account for the token.',
  13: 'The payer or the receiver has no trustline for this token.',
};
/** Numbers both contracts use, and the one method where the number is ours. */
const OURS_ONLY_IN = { 6: 'cancel', 9: 'open_till' };

const CONTRACT_ERROR = /Error\(Contract, #(\d+)\)/;
/** True when a contract said no, as opposed to the network failing. */
export const saidNo = (error) => CONTRACT_ERROR.test(String(error?.message));

/** Turn a host error into a sentence a person can act on. */
export function explain(error) {
  const text = String(error?.message || error);
  const code = text.match(CONTRACT_ERROR)?.[1];
  const ours = ERRORS[code] && (!OURS_ONLY_IN[code] || OURS_ONLY_IN[code] === error?.method);
  if (code && (ours || TOKEN_ERRORS[code])) return ours ? ERRORS[code] : TOKEN_ERRORS[code];
  if (/trustline/i.test(text)) return 'The account has no trustline for this token.';
  if (/balance is not sufficient|resulting balance/i.test(text)) return 'The balance does not cover this.';
  if (PASSING.test(text)) return 'The Stellar RPC is busy or cannot be reached. Try again in a moment.';
  if (/Account not found/i.test(text)) return 'This account does not exist on the network yet. Fund it first.';
  return text.split('\n')[0].slice(0, 300);
}

export const arg = {
  address: (v) => S.Address.fromString(v).toScVal(),
  i128: (v) => S.nativeToScVal(BigInt(v), { type: 'i128' }),
  u64: (v) => S.nativeToScVal(BigInt(v), { type: 'u64' }),
  u32: (v) => S.nativeToScVal(Number(v), { type: 'u32' }),
  bool: (v) => S.nativeToScVal(Boolean(v)),
};

function draft(account, contractId, method, args) {
  return new S.TransactionBuilder(account, { fee: S.BASE_FEE, networkPassphrase: config.passphrase })
    .addOperation(new S.Contract(contractId).call(method, ...args))
    .setTimeout(120)
    .build();
}

/**
 * Call a read-only contract function by simulation. Costs nothing, needs no key.
 * `since` asks for an answer at least as new as that ledger: the public RPC is
 * several nodes, and the one that answers may be a little behind.
 */
export async function read(contractId, method, args = [], since = 0) {
  // Any well formed account works as the source of a simulation.
  const anyone = new S.Account(S.Keypair.random().publicKey(), '0');
  for (let i = 0; i < 6; i++) {
    const sim = await patiently(() => rpc.simulateTransaction(draft(anyone, contractId, method, args)));
    if (sim.latestLedger < since) { await sleep(1000); continue; }
    // The contract said no, as opposed to the RPC not answering.
    if (sim.error) throw Object.assign(new Error(sim.error), { fromContract: true });
    return S.scValToNative(sim.result.retval);
  }
  throw new Error('The Stellar RPC is behind. Try again in a moment.');
}

// A new mandate takes the next number, and a transaction must name every entry
// it writes before it is signed. When others sign up in the same few seconds the
// number has moved on by the time it runs, so the next few are named as well,
// with room to load them, since by then they exist.
const SPARE_IDS = 5;
const SPARE_FEE = 50_000n; // stroops, more than naming them costs

function nameNextIds(sim, contractId) {
  const id = S.scValToNative(sim.result.retval);
  const spare = Array.from({ length: SPARE_IDS }, (_, i) => S.xdr.LedgerKey.contractData(new S.xdr.LedgerKeyContractData({
    contract: S.Address.fromString(contractId).toScAddress(),
    key: S.xdr.ScVal.scvVec([S.nativeToScVal('Mandate', { type: 'symbol' }), arg.u64(id + BigInt(i + 1))]),
    durability: S.xdr.ContractDataDurability.persistent,
  })));
  const { instructions, diskReadBytes, writeBytes } = sim.transactionData.build().resources;
  sim.transactionData
    .appendFootprint([], spare)
    .setResources(instructions + 1_000_000, diskReadBytes + SPARE_IDS * 800, writeBytes + SPARE_IDS * 800)
    .setResourceFee(BigInt(sim.minResourceFee) + SPARE_FEE);
}

/** Build a transaction for `source` to sign. Simulation fills in fees and footprint. */
export async function build(source, contractId, method, args) {
  const account = await patiently(() => rpc.getAccount(source));
  const tx = draft(account, contractId, method, args);
  const sim = await patiently(() => rpc.simulateTransaction(tx));
  if (sim.error) throw Object.assign(new Error(sim.error), { method });
  if (contractId === config.mandate && method === 'create') nameNextIds(sim, contractId);
  return S.rpc.assembleTransaction(tx, sim).build().toXDR();
}

function refusal(result) {
  let code = '';
  try { code = result.result().switch().name; } catch {}
  return {
    txBadSeq: 'The account sent another transaction in the meantime. Try again.',
    txTooLate: 'The transaction was signed too late. Try again.',
    txBadAuth: 'The transaction is not signed by the right account.',
    txBadAuthExtra: 'The transaction is not signed by the right account.',
    txInsufficientBalance: 'The account has too little XLM for the network fee.',
    txNoAccount: 'This account does not exist on the network yet. Fund it first.',
  }[code] || `The network refused the transaction${code ? ` (${code})` : ''}.`;
}

/** Send a signed transaction and wait for the network's verdict. */
export async function submit(signedXdr) {
  let tx;
  try {
    tx = S.TransactionBuilder.fromXDR(signedXdr, config.passphrase);
  } catch {
    throw new Refused('this is not a Stellar transaction');
  }
  // Sending the same signed transaction twice is safe: it can only run once.
  let sent = await patiently(() => rpc.sendTransaction(tx));
  for (let i = 0; i < 5 && sent.status === 'TRY_AGAIN_LATER'; i++) {
    await sleep(3000);
    sent = await patiently(() => rpc.sendTransaction(tx));
  }
  if (sent.status === 'TRY_AGAIN_LATER') throw new Error('The network is busy and did not take the transaction. Try again in a moment.');
  if (sent.status === 'ERROR') throw new Error(refusal(sent.errorResult));
  const done = await patiently(() => rpc.pollTransaction(sent.hash, { attempts: 40 }));
  if (done.status === 'NOT_FOUND') throw new Error(`Transaction ${sent.hash} is sent but not confirmed yet. Look for it before you try again.`);
  if (done.status !== 'SUCCESS') {
    // It worked when it was built, so something it depends on moved since.
    throw Object.assign(new Error(`The transaction failed because things changed while it was signed. Only the network fee was taken. Try again. (${sent.hash})`), { again: true });
  }
  return { hash: sent.hash, result: done.returnValue ? S.scValToNative(done.returnValue) : null };
}

/** Build, sign with a local key, and send. Used by the keeper. */
export async function call(keypair, contractId, method, args) {
  const tx = S.TransactionBuilder.fromXDR(await build(keypair.publicKey(), contractId, method, args), config.passphrase);
  tx.sign(keypair);
  return submit(tx.toXDR());
}

export const symbolTopic = (name) => S.nativeToScVal(name, { type: 'symbol' }).toXDR('base64');
export const addressTopic = (address) => S.Address.fromString(address).toScVal().toXDR('base64');
export const native = (scval) => S.scValToNative(scval);
export const isAccount = (v) => typeof v === 'string' && S.StrKey.isValidEd25519PublicKey(v);
export const isContract = (v) => typeof v === 'string' && S.StrKey.isValidContract(v);
export const isParty = (v) => isAccount(v) || isContract(v);
export { Keypair } from '@stellar/stellar-sdk';
