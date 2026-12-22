// Settings. Everything has a testnet default, so `npm start` runs with no setup.
import { readFileSync } from 'node:fs';

const deployed = JSON.parse(readFileSync(new URL('../deployments.json', import.meta.url)));
const net = process.env.ENCORE_NETWORK || 'testnet';
const d = deployed[net];
if (!d) throw new Error(`no deployment known for network "${net}"`);

export const config = {
  network: net,
  passphrase: d.passphrase,
  rpc: process.env.ENCORE_RPC || d.rpc,
  // What the pages are told. A private RPC address may carry an access key.
  publicRpc: d.rpc,
  friendbot: d.friendbot || null,
  mandate: process.env.ENCORE_MANDATE || d.mandate,
  // The ledger the contract was deployed in. Nothing to read before it.
  since: process.env.ENCORE_MANDATE ? 0 : d.since || 0,
  tokens: d.tokens,
  port: Number(process.env.ENCORE_PORT || 8930),
  host: process.env.ENCORE_HOST || '127.0.0.1',
  dataDir: process.env.ENCORE_DATA || new URL('../data/', import.meta.url).pathname,
  keeperSecret: process.env.ENCORE_KEEPER_SECRET || null,
  keeper: process.env.ENCORE_KEEPER !== 'off',
  pollMs: Number(process.env.ENCORE_POLL_MS || 5000),
  // Token approvals may run about 180 days ahead (3,110,400 ledgers). Stay inside that.
  approveLedgers: 3_000_000,
};
