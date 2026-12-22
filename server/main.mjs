// Encore server: serves the app, builds transactions for wallets to sign,
// follows the chain, and runs the keeper. It holds no user funds and no user keys.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { rpc, read, build, submit, arg, explain, saidNo, patiently, isAccount, isContract, isParty, Refused } from './chain.mjs';
import { state, sync, stats, findTill, withRenewal } from './indexer.mjs';
import { startKeeper, keeperAddress } from './keeper.mjs';
import { invoiceAddress } from './muxed.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const VENDOR = {
  '/vendor/stellar-sdk.js': 'node_modules/@stellar/stellar-sdk/dist/stellar-sdk.min.js',
  '/vendor/freighter.js': 'node_modules/@stellar/freighter-api/build/index.min.js',
  '/vendor/qrcode.js': 'node_modules/qrcode-generator/dist/qrcode.js',
};
const PAGES = { '/': 'index.html', '/merchant': 'merchant.html', '/pay': 'pay.html', '/account': 'account.html' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const need = (ok, message) => { if (!ok) throw new Refused(message); };
const amount = (v, what) => { need(/^[1-9]\d{0,30}$/.test(String(v)), `${what} must be a positive whole number of base units`); return String(v); };
const whole = (v, what, max) => { const n = Number(v); need(Number.isInteger(n) && n > 0 && n <= max, `${what} must be between 1 and ${max}`); return n; };
const token = (v) => { need(config.tokens.some((t) => t.id === v), 'unknown token'); return v; };
const invoiceNumber = (v) => { need(/^\d{1,20}$/.test(String(v)) && BigInt(v) < 2n ** 64n, 'bad invoice number'); return BigInt(v).toString(); };
const mandateId = (v) => { need(/^[1-9]\d{0,18}$/.test(String(v)), 'bad mandate id'); return String(v); };

// What each action is, as a contract call. The wallet signs exactly this.
const ACTIONS = {
  async subscribe(a) { return create(a, true); },
  async budget(a) { return create(a, false); },
  async renew(a) {
    const m = state.mandates[mandateId(a.id)];
    need(m, 'no such mandate');
    const periods = whole(a.periods, 'periods', 1000);
    const left = Number(BigInt(m.reserved) / BigInt(m.cap)) + 1;
    return [m.payer, config.mandate, 'renew', [arg.u64(m.id), arg.u32(periods), arg.u32(await approveUntil(m.period, left + periods))]];
  },
  async cancel(a) {
    need(isAccount(a.by), 'bad address');
    return [a.by, config.mandate, 'cancel', [arg.u64(mandateId(a.id)), arg.address(a.by)]];
  },
  async draw(a) {
    const m = state.mandates[mandateId(a.id)];
    need(m, 'no such mandate');
    return [m.payee, config.mandate, 'draw', [arg.u64(m.id), arg.i128(amount(a.amount, 'amount'))]];
  },
  async open_till(a) {
    need(isAccount(a.merchant), 'bad merchant address');
    return [a.merchant, config.mandate, 'open_till', [arg.address(a.merchant)]];
  },
  async sweep(a) {
    need(isAccount(a.source) && isContract(a.till), 'bad address');
    return [a.source, a.till, 'sweep', [arg.address(token(a.token))]];
  },
  async pay_invoice(a) {
    need(isAccount(a.from) && isAccount(a.merchant), 'bad address');
    const till = await findTill(a.merchant);
    need(till, 'this merchant has no till yet');
    const to = invoiceAddress(till, invoiceNumber(a.invoice));
    return [a.from, token(a.token), 'transfer', [arg.address(a.from), arg.address(to), arg.i128(amount(a.amount, 'amount'))]];
  },
};

/**
 * The ledger an approval for `periods` periods should last until: the time they
 * take and a quarter more, plus a week, within what the network allows. Longer
 * would only cost the payer more rent, since the network charges it by the day.
 */
async function approveUntil(period, periods) {
  const needed = Math.ceil((Number(period) * periods * 1.25) / 5) + 7 * 17_280;
  return (await patiently(() => rpc.getLatestLedger())).sequence + Math.min(needed, config.approveLedgers);
}

const LONGEST_DAYS = 170;
async function create(a, fixed) {
  need(isAccount(a.payer) && isParty(a.payee), 'bad address');
  need(a.payer !== a.payee, 'payer and payee must differ');
  // An approval on Stellar lives about 180 days at most. Terms that outlast it
  // would promise charges that can never be collected.
  const days = Math.floor((whole(a.period, 'period', 10 * 365 * 86400) * whole(a.periods, 'periods', 1000)) / 86400);
  need(days <= LONGEST_DAYS, `an approval can last ${LONGEST_DAYS} days at most, and these terms run ${days} days. Choose fewer or shorter periods`);
  return [a.payer, config.mandate, 'create', [
    arg.address(a.payer), arg.address(a.payee), arg.address(token(a.token)),
    arg.i128(amount(a.cap, 'cap')), arg.u64(whole(a.period, 'period', 10 * 365 * 86400)),
    arg.bool(fixed), arg.u32(whole(a.periods, 'periods', 1000)), arg.u32(await approveUntil(a.period, Number(a.periods))),
  ]];
}

const API = {
  'GET /api/config': () => ({
    network: config.network, passphrase: config.passphrase, rpc: config.publicRpc, friendbot: config.friendbot,
    mandate: config.mandate, tokens: config.tokens, keeper: keeperAddress(),
  }),
  'GET /api/stats': () => ({ ...stats(), feed: state.feed.slice(0, 40) }),
  'GET /api/mandates': (q) => {
    const all = Object.values(state.mandates).filter((m) => (!q.payer || m.payer === q.payer) && (!q.payee || m.payee === q.payee));
    return all.sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 500).map(withRenewal);
  },
  'GET /api/balance': async (q) => {
    need(isParty(q.address), 'bad address');
    // An account without a trustline for the token has no balance to read. That
    // is an answer. An RPC that does not reply is not, and must not look like one.
    const balance = await read(token(q.token), 'balance', [arg.address(q.address)]).catch((e) => {
      if (e.fromContract) return null;
      throw e;
    });
    return { balance: balance === null ? null : balance.toString() };
  },
  'GET /api/till': async (q) => {
    need(isAccount(q.merchant), 'bad merchant address');
    const till = await findTill(q.merchant);
    return { till, payments: till ? state.payments.filter((p) => p.till === till).slice(0, 200) : [] };
  },
  'GET /api/invoice': async (q) => {
    need(isAccount(q.merchant), 'bad merchant address');
    const number = invoiceNumber(q.n);
    const till = await findTill(q.merchant);
    need(till, 'this merchant has no till yet');
    return { till, address: invoiceAddress(till, number), number, payments: state.payments.filter((p) => p.till === till && p.invoice === number) };
  },
  'POST /api/build': async (_, body) => {
    need(Object.hasOwn(ACTIONS, String(body.action)), 'unknown action');
    const [source, contract, method, args] = await ACTIONS[body.action](body);
    return { xdr: await build(source, contract, method, args), source };
  },
  'POST /api/submit': async (_, body) => {
    need(typeof body.xdr === 'string' && body.xdr.length < 20000, 'bad transaction');
    const done = await submit(body.xdr);
    await sync().catch(() => {});
    return JSON.parse(JSON.stringify(done, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  },
};

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    need(size < 65536, 'request too large');
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { throw new Refused('the request body is not JSON'); }
  need(data && typeof data === 'object', 'the request body must be a JSON object');
  return data;
}

function send(res, status, type, content) {
  res.writeHead(status, {
    'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    // Nobody may put a page with a Subscribe button inside a frame of their own.
    'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'none'", 'x-frame-options': 'DENY',
  });
  res.end(content);
}

async function serveFile(res, path) {
  const file = VENDOR[path] ? join(ROOT, VENDOR[path]) : join(PUBLIC, normalize(PAGES[path] || path));
  if (!VENDOR[path] && !file.startsWith(PUBLIC + sep)) return send(res, 404, 'text/plain', 'not found');
  try {
    send(res, 200, TYPES[extname(file)] || 'application/octet-stream', await readFile(file));
  } catch {
    send(res, 404, 'text/plain', 'not found');
  }
}

const server = createServer(async (req, res) => {
  // A path like "//" is no valid URL. It must not take the server down.
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, 'text/plain', 'bad request'); }
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const handler = API[`${method} ${url.pathname}`];
  if (!handler) return method === 'GET' ? serveFile(res, url.pathname) : send(res, 405, 'text/plain', 'method not allowed');
  try {
    const result = await handler(Object.fromEntries(url.searchParams), req.method === 'POST' ? await body(req) : null);
    send(res, 200, 'application/json', JSON.stringify(result));
  } catch (e) {
    send(res, e instanceof Refused || saidNo(e) ? 400 : 502, 'application/json', JSON.stringify({ error: e instanceof Refused ? e.message : explain(e), again: e.again }));
  }
});

async function follow() {
  try { await sync(); } catch (e) { console.error(new Date().toISOString(), 'sync', explain(e)); }
  setTimeout(follow, config.pollMs);
}

follow();
if (config.keeper) startKeeper();
server.listen(config.port, config.host, () => {
  console.log(`Encore on http://${config.host}:${config.port} (${config.network}, contract ${config.mandate})`);
});
