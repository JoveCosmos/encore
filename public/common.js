// Shared by every page: the header, the wallet, the API, and formatting.
// The wallet only ever signs. Transactions are built by the server from the
// action the page names, and the wallet shows what it is asked to sign.

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
};

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json().catch(() => ({ error: `the server answered ${res.status}` }));
  if (!res.ok) throw new Error(data.error || `the server answered ${res.status}`);
  return data;
}

let config;
const tokenById = (id) => config.tokens.find((t) => t.id === id) || { code: '?', decimals: 7 };
const tokenByCode = (code) => config.tokens.find((t) => t.code === code);

// Amounts travel as whole base units in strings. These two convert for people.
function toUnits(text, decimals) {
  const m = String(text).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!m || (m[2] || '').length > decimals) throw new Error('Enter an amount like 12.50');
  const units = BigInt(m[1] + (m[2] || '').padEnd(decimals, '0'));
  if (units <= 0n) throw new Error('The amount must be more than zero');
  return units.toString();
}
function fromUnits(units, decimals) {
  const s = BigInt(units).toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, -decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac.padEnd(2, '0')}` : whole;
}
/** A balance for reading at a glance: two decimals, rounded down. */
function roughly(units, tokenId) {
  const t = tokenById(tokenId);
  const cut = 10n ** BigInt(t.decimals - 2);
  return `${fromUnits(((BigInt(units) / cut) * cut).toString(), t.decimals)} ${t.code}`;
}
const money = (units, tokenId) => `${fromUnits(units, tokenById(tokenId).decimals)} ${tokenById(tokenId).code}`;
const short = (address) => (address ? `${address.slice(0, 5)}...${address.slice(-5)}` : '');

const PERIODS = [
  [60, 'minute'], [3600, 'hour'], [86400, 'day'], [604800, 'week'], [2592000, '30 days'], [31536000, 'year'],
];
function every(seconds) {
  const s = Number(seconds);
  const named = PERIODS.find(([n]) => n === s);
  if (named) return `every ${named[1]}`;
  if (s % 86400 === 0) return `every ${s / 86400} days`;
  if (s % 3600 === 0) return `every ${s / 3600} hours`;
  if (s % 60 === 0) return `every ${s / 60} minutes`;
  return `every ${s} seconds`;
}
function when(unixOrIso) {
  const d = typeof unixOrIso === 'string' && unixOrIso.includes('T') ? new Date(unixOrIso) : new Date(Number(unixOrIso) * 1000);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function toast(text, bad = false) {
  let t = $('#toast');
  if (!t) document.body.append((t = el('div', { id: 'toast', role: 'status' })));
  t.textContent = text;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ''), bad ? 9000 : 4500);
}

function mandateStatus(m) {
  if (!m.active) return ['off', 'Cancelled'];
  if (m.misses > 0) return ['bad', `Past due, ${m.misses} missed`];
  if (BigInt(m.reserved) < BigInt(m.cap)) return ['warn', 'Needs renewal'];
  return ['ok', 'Active'];
}
const mark = ([kind, text]) => el('span', { className: `mark ${kind}`, textContent: text });

// ---- Wallet ---------------------------------------------------------------

const wallet = {
  kind: localStorage.getItem('encore.wallet') || null,
  address: null,
  listeners: [],
  onChange(fn) { this.listeners.push(fn); },

  async restore() {
    try {
      if (this.kind === 'demo') this.address = demoKey().publicKey();
      if (this.kind === 'freighter') {
        const r = await window.freighterApi.getAddress();
        this.address = r.address || null;
      }
    } catch { this.address = null; }
    if (!this.address) this.kind = null;
  },

  async connect(kind) {
    if (kind === 'demo') {
      const key = demoKey(true);
      const funded = await api(`/api/balance?address=${key.publicKey()}&token=${tokenByCode('XLM').id}`);
      if (funded.balance === null || funded.balance === '0') {
        toast('Funding your demo wallet from the testnet faucet...');
        const res = await fetch(`${config.friendbot}?addr=${key.publicKey()}`);
        if (!res.ok) throw new Error('The testnet faucet did not answer. Try again in a moment.');
      }
      this.address = key.publicKey();
    } else {
      const fr = window.freighterApi;
      const there = await fr.isConnected();
      if (!there.isConnected) throw new Error('Freighter is not installed in this browser.');
      const access = await fr.requestAccess();
      if (access.error) throw new Error(access.error.message || String(access.error));
      this.address = access.address;
    }
    this.kind = kind;
    localStorage.setItem('encore.wallet', kind);
    this.listeners.forEach((fn) => fn());
  },

  disconnect() {
    this.kind = this.address = null;
    localStorage.removeItem('encore.wallet');
    this.listeners.forEach((fn) => fn());
  },

  async sign(xdr) {
    if (this.kind === 'demo') {
      const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, config.passphrase);
      tx.sign(demoKey());
      return tx.toXDR();
    }
    const r = await window.freighterApi.signTransaction(xdr, { networkPassphrase: config.passphrase, address: this.address });
    if (r.error) throw new Error(r.error.message || String(r.error));
    return r.signedTxXdr;
  },
};

// The demo wallet is a throwaway testnet key kept in this browser, so the app
// can be tried without installing anything. It is never offered off testnet.
function demoKey(create = false) {
  let secret = localStorage.getItem('encore.demoKey');
  if (!secret && create) {
    secret = StellarSdk.Keypair.random().secret();
    localStorage.setItem('encore.demoKey', secret);
  }
  if (!secret) throw new Error('no demo wallet');
  return StellarSdk.Keypair.fromSecret(secret);
}

function chooseWallet() {
  return new Promise((resolve) => {
    const dialog = el('dialog', {},
      el('h2', { textContent: 'Connect a wallet' }),
      el('p', { className: 'soft', textContent: 'Encore never holds your keys. Your wallet signs each action.', style: 'margin-top:8px' }));
    const pick = (kind) => async () => {
      dialog.close();
      dialog.remove();
      try { await wallet.connect(kind); } catch (e) { toast(e.message, true); }
      resolve();
    };
    if (config.network === 'testnet') {
      dialog.append(el('button', { className: 'choice primary', onclick: pick('demo') }, 'Demo wallet',
        el('small', { textContent: 'A throwaway testnet key made in this browser and funded by the faucet. Nothing to install.' })));
    }
    dialog.append(el('button', { className: 'choice', onclick: pick('freighter') }, 'Freighter',
      el('small', { textContent: 'The browser extension, set to ' + config.network + '.' })));
    dialog.append(el('button', { className: 'choice small', textContent: 'Not now', onclick: () => { dialog.close(); dialog.remove(); resolve(); } }));
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Build the named action on the server, sign it in the wallet, send it. */
async function act(action, args, button) {
  if (!wallet.address) {
    await chooseWallet();
    if (!wallet.address) return null;
    return null; // the page redraws for the connected wallet; the person presses again
  }
  if (button) button.disabled = true;
  try {
    const { xdr } = await api('/api/build', { action, ...args });
    const signed = await wallet.sign(xdr);
    const done = await api('/api/submit', { xdr: signed });
    return done;
  } catch (e) {
    toast(e.message, true);
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

// ---- Page frame -----------------------------------------------------------

function frame(current) {
  const links = [['/', 'Overview'], ['/merchant', 'Merchant'], ['/account', 'My payments']];
  const bar = el('div', { className: 'wallet' });
  const draw = () => {
    bar.replaceChildren();
    if (wallet.address) {
      bar.append(
        el('span', { className: 'mono', textContent: short(wallet.address), title: wallet.address }),
        el('span', { className: 'net', textContent: wallet.kind === 'demo' ? 'demo wallet' : 'freighter' }),
        el('button', { className: 'small', textContent: 'Disconnect', onclick: () => wallet.disconnect() }));
    } else {
      bar.append(el('button', { className: 'small', textContent: 'Connect wallet', onclick: chooseWallet }));
    }
  };
  wallet.onChange(draw);
  draw();
  document.body.prepend(el('header', { className: 'top' }, el('div', { className: 'wrap' },
    el('a', { className: 'brand', href: '/' }, 'Enc', el('b', { textContent: 'o' }), 're'),
    el('nav', { className: 'main', ariaLabel: 'Main' }, ...links.map(([href, text]) => {
      const a = el('a', { href, textContent: text });
      if (href === current) a.setAttribute('aria-current', 'page');
      return a;
    })),
    el('span', { className: 'net', textContent: config.network }),
    bar)));
  document.body.append(el('footer', {}, el('div', { className: 'wrap' },
    el('p', {}, 'Contract ', el('span', { className: 'mono', textContent: config.mandate }), ' on Stellar ' + config.network + '. Encore holds no funds and no keys.'))));
}

/** Every page starts here. */
async function start(current, main) {
  config = await api('/api/config');
  await wallet.restore();
  frame(current);
  wallet.onChange(main);
  await main();
}
