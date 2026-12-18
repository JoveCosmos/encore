// Everything that talks to the Stellar RPC: reads, transaction building, sending.
import * as S from '@stellar/stellar-sdk';
import { config } from './config.mjs';

export const rpc = new S.rpc.Server(config.rpc);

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

/** Turn a host error into a sentence a person can act on. */
export function explain(error) {
  const text = String(error?.message || error);
  const code = text.match(/Error\(Contract, #(\d+)\)/);
  if (code && ERRORS[code[1]]) return ERRORS[code[1]];
  if (/trustline/i.test(text)) return 'The account has no trustline for this token.';
  if (/balance is not sufficient|resulting balance/i.test(text)) return 'The balance does not cover this.';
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

/** Call a read-only contract function by simulation. Costs nothing, needs no key. */
export async function read(contractId, method, args = []) {
  // Any well formed account works as the source of a simulation.
  const anyone = new S.Account(S.Keypair.random().publicKey(), '0');
  const sim = await rpc.simulateTransaction(draft(anyone, contractId, method, args));
  if (sim.error) throw new Error(sim.error);
  return S.scValToNative(sim.result.retval);
}

/** Build a transaction for `source` to sign. Simulation fills in fees and footprint. */
export async function build(source, contractId, method, args) {
  const account = await rpc.getAccount(source);
  const prepared = await rpc.prepareTransaction(draft(account, contractId, method, args));
  return prepared.toXDR();
}

/** Send a signed transaction and wait for the network's verdict. */
export async function submit(signedXdr) {
  const tx = S.TransactionBuilder.fromXDR(signedXdr, config.passphrase);
  const sent = await rpc.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`the network refused the transaction (${JSON.stringify(sent.errorResult ?? sent.status)})`);
  const done = await rpc.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== 'SUCCESS') throw new Error(`transaction ${sent.hash} ended as ${done.status}`);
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
