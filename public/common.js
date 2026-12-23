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
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
    .catch(() => { throw new Error('The Encore server cannot be reached. Check that it is running, then try again.'); });
  const data = await res.json().catch(() => ({ error: `the server answered ${res.status}` }));
  if (!res.ok) {
    const again = data.again || /in the meantime|ended as FAILED/.test(data.error);
    throw Object.assign(new Error(plainly(data.error || `the server answered ${res.status}`)), { again });
  }
  return data;
}

// Errors from the network and from wallets, as a sentence a person can act on.
const SAYINGS = [
  [/processing limit|timeout|timed out|ended as NOT_FOUND|429|503|fetch failed/i, 'The Stellar testnet is slow to answer. Wait a moment and try again.'],
  [/TRY_AGAIN_LATER|bad_?seq|txBadSeq/i, 'Another transaction from this wallet is still being sent. Wait a few seconds and try again.'],
  [/declined|rejected|denied/i, 'You declined it in your wallet. Nothing was sent.'],
  [/ended as FAILED/i, 'The network refused this payment. Nothing was taken. Check the balance and try again.'],
  [/HostError|refused the transaction|Error\(/i, 'The network refused this. Nothing was taken. Check the amount and the balance, then try again.'],
];
function plainly(text) {
  const known = SAYINGS.find(([pattern]) => pattern.test(text));
  if (known) return known[1];
  const line = String(text).replace(/ \([0-9a-f]{64}\)/, '').slice(0, 200);
  return line.charAt(0).toUpperCase() + line.slice(1) + (/[.!?]$/.test(line) ? '' : '.');
}

let config;
const tokenById = (id) => config.tokens.find((t) => t.id === id) || { code: '?', decimals: 7 };
const tokenByCode = (code) => config.tokens.find((t) => t.code === code);

// Amounts travel as whole base units in strings. These two convert for people.
function toUnits(text, decimals) {
  const m = String(text).trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error('Enter an amount like 12.50, with a point and no commas.');
  if ((m[2] || '').length > decimals) throw new Error(`Use at most ${decimals} digits after the point.`);
  if (m[1].length > 15) throw new Error('That amount is too large.');
  const units = BigInt(m[1] + (m[2] || '').padEnd(decimals, '0'));
  if (units <= 0n) throw new Error('The amount must be more than zero.');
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
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const short = (address) => (address ? `${address.slice(0, 5)}...${address.slice(-5)}` : '');

const PERIODS = [
  [60, 'minute'], [3600, 'hour'], [86400, 'day'], [604800, 'week'], [2592000, '30 days'], [31536000, 'year'],
];
// The network lets a token approval run about 173 days ahead, so an approval
// covers at most as many periods as fit in 170.
const LONGEST_APPROVAL = 170 * 86400;
const mostPeriods = (period) => Math.min(1000, Math.floor(LONGEST_APPROVAL / Number(period)));
/** Choices for "how many periods", inside that limit, as options for a select. */
function countOptions(counts, preferred, period, name = (n) => String(n)) {
  const fit = counts.filter((n) => n <= mostPeriods(period));
  const chosen = fit.includes(preferred) ? preferred : fit[fit.length - 1];
  return fit.map((n) => el('option', { value: n, textContent: name(n), defaultSelected: n === chosen }));
}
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
  if (Number.isNaN(d.getTime())) return '';
  const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return d.toLocaleString(undefined, { ...year, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
/** Links to a public explorer, so nothing here has to be taken on trust. */
const explorer = (kind, id) => `https://stellar.expert/explorer/${config.network === 'testnet' ? 'testnet' : 'public'}/${kind}/${encodeURIComponent(id)}`;
const txLink = (hash, text = hash.slice(0, 10)) => el('a', { className: 'mono soft', href: explorer('tx', hash), textContent: text, title: `See transaction ${hash} on stellar.expert`, target: '_blank', rel: 'noopener' });

async function copy(text, said) {
  try {
    await navigator.clipboard.writeText(text);
    toast(said);
  } catch { toast('This browser does not let the page copy. Select the text and copy it by hand.', true); }
}

function toast(text, bad = false, ms = bad ? 9000 : 4500) {
  let t = $('#toast');
  if (!t) document.body.append((t = el('div', { id: 'toast' })));
  t.setAttribute('role', bad ? 'alert' : 'status');
  t.textContent = text;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = ''), ms);
}

/** The approval is used up or has ended. A budget still works while some of it is left. */
function lapsed(m) {
  if (m.fixed) return m.needs_renewal ?? BigInt(m.reserved) < BigInt(m.cap);
  return m.reserved === '0' || Number(m.approval_ends ?? Infinity) < now();
}
/** A lapsed approval comes first: only the payer can fix that, by renewing. */
function mandateStatus(m) {
  if (!m.active) return ['off', 'Cancelled'];
  if (lapsed(m)) return ['warn', 'Needs renewal'];
  if (m.misses > 0) return ['bad', `Past due, ${m.misses} missed`];
  return ['ok', 'Active'];
}
const now = () => Math.floor(Date.now() / 1000);
function nextCharge(m) {
  if (!m.active) return 'None, cancelled';
  if (lapsed(m)) return 'None until renewed';
  if (m.misses >= 3) return 'Stopped after 3 misses, renew to restart';
  return Number(m.mark) <= now() ? 'Due now' : when(m.mark);
}
/** The contract resets the used amount at the next draw, so an ended period reads as unused. */
const spentNow = (m) => (now() >= Number(m.mark) + Number(m.period) ? '0' : m.spent);
const mark = ([kind, text]) => el('span', { className: `mark ${kind}`, textContent: text });

// ---- Wallet ---------------------------------------------------------------

// The choice belongs to the tab first, so one browser can hold the merchant in
// one tab and the customer in another.
const DEMO = { demo: 'encore.demoKey', demo2: 'encore.demoKey2' };
const NAMES = { demo: 'Demo wallet 1', demo2: 'Demo wallet 2', freighter: 'Freighter' };

/** An address, shortened, linked to the explorer. */
const who = (address) => el('a', { className: 'mono', href: explorer(address.startsWith('C') ? 'contract' : 'account', address), textContent: short(address), title: address, target: '_blank', rel: 'noopener' });

const wallet = {
  kind: sessionStorage.getItem('encore.wallet') || localStorage.getItem('encore.wallet') || null,
  address: null,
  listeners: [],
  onChange(fn) { this.listeners.push(fn); },

  async restore() {
    try {
      if (DEMO[this.kind]) this.address = demoKey(this.kind).publicKey();
      if (this.kind === 'freighter') {
        const r = await window.freighterApi.getAddress();
        this.address = r.address || null;
      }
    } catch { this.address = null; }
    if (!this.address) this.kind = null;
  },

  async connect(kind) {
    if (DEMO[kind]) {
      const key = demoKey(kind, true);
      const funded = await api(`/api/balance?address=${key.publicKey()}&token=${tokenByCode('XLM').id}`);
      if (funded.balance === null || funded.balance === '0') {
        toast('Making your demo wallet and funding it from the testnet faucet. This takes a few seconds...', false, 60000);
        const res = await fetch(`${config.friendbot}?addr=${key.publicKey()}`).catch(() => ({ ok: false }));
        if (!res.ok) throw new Error('The testnet faucet did not answer. Try again in a moment.');
        // The faucet answers before every server has seen the new account.
        for (let i = 0; i < 15; i++) {
          const { balance } = await api(`/api/balance?address=${key.publicKey()}&token=${tokenByCode('XLM').id}`).catch(() => ({ balance: null }));
          if (balance !== null) break;
          await pause(1000);
        }
        toast('Your demo wallet is ready, with test XLM from the faucet.');
      }
      this.address = key.publicKey();
    } else {
      const fr = window.freighterApi;
      const there = await fr.isConnected();
      if (!there.isConnected) throw new Error('Freighter is not installed in this browser.');
      const access = await fr.requestAccess();
      if (access.error) throw new Error(plainly(access.error.message || String(access.error)));
      const net = await fr.getNetworkDetails();
      if (net.networkPassphrase !== config.passphrase) throw new Error(`Freighter is on another network. Set it to ${config.network} and connect again.`);
      this.address = access.address;
    }
    this.kind = kind;
    sessionStorage.setItem('encore.wallet', kind);
    localStorage.setItem('encore.wallet', kind);
    this.listeners.forEach((fn) => fn());
  },

  disconnect() {
    this.kind = this.address = null;
    sessionStorage.removeItem('encore.wallet');
    localStorage.removeItem('encore.wallet');
    this.listeners.forEach((fn) => fn());
  },

  async sign(xdr) {
    if (DEMO[this.kind]) {
      const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, config.passphrase);
      tx.sign(demoKey(this.kind));
      return tx.toXDR();
    }
    const r = await window.freighterApi.signTransaction(xdr, { networkPassphrase: config.passphrase, address: this.address });
    if (r.error) throw new Error(plainly(r.error.message || String(r.error)));
    return r.signedTxXdr;
  },
};

// The demo wallets are throwaway testnet keys kept in this browser, so the app
// can be tried without installing anything. They are never offered off testnet.
function demoKey(kind, create = false) {
  let secret = localStorage.getItem(DEMO[kind]);
  if (!secret && create) {
    secret = StellarSdk.Keypair.random().secret();
    localStorage.setItem(DEMO[kind], secret);
  }
  if (!secret) throw new Error('no demo wallet');
  return StellarSdk.Keypair.fromSecret(secret);
}

function chooseWallet() {
  return new Promise((resolve) => {
    const dialog = el('dialog', {},
      el('h2', { id: 'walletTitle', textContent: 'Connect a wallet' }),
      el('p', { className: 'soft', textContent: 'Encore never holds your keys. Your wallet signs each action.', style: 'margin-top:8px' }));
    dialog.setAttribute('aria-labelledby', 'walletTitle');
    let picked = null;
    const choice = (kind, className, text, about) => dialog.append(el('button', { className: `choice ${className}`, onclick: () => { picked = kind; dialog.close(); } }, text,
      el('small', { textContent: about })));
    if (config.network === 'testnet') {
      choice('demo', 'primary', NAMES.demo, 'A throwaway testnet key made in this browser and funded by the faucet. Nothing to install.');
      choice('demo2', '', NAMES.demo2, 'A second one, so you can play the merchant in one tab and the customer in another.');
    }
    choice('freighter', '', NAMES.freighter, `The browser extension, set to ${config.network}.`);
    dialog.append(el('button', { className: 'choice small', textContent: 'Not now', onclick: () => dialog.close() }));
    // Escape closes a dialog too, so everything after the choice hangs on "close".
    dialog.addEventListener('close', async () => {
      dialog.remove();
      if (picked) await connectTo(picked);
      resolve();
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}
async function connectTo(kind) {
  try { await wallet.connect(kind); } catch (e) { toast(plainly(e.message), true); }
}

/** True while an action runs. Pages do not redraw under it, so a button cannot be pressed twice. */
let acting = false;

/** Build the named action on the server, sign it in the wallet, send it. */
async function act(action, args, button) {
  if (!wallet.address) {
    await chooseWallet();
    return null; // the page redraws for the connected wallet; the person presses again
  }
  if (acting) return null;
  acting = true;
  const text = button?.textContent;
  const say = (t) => { if (button) button.textContent = t; };
  if (button) button.disabled = true;
  try {
    for (let tries = 1; ; tries++) {
      try {
        say('Preparing...');
        const { xdr } = await api('/api/build', { action, ...args });
        say(wallet.kind === 'freighter' ? 'Sign in Freighter...' : 'Signing...');
        const signed = await wallet.sign(xdr);
        say('Sending...');
        return await api('/api/submit', { xdr: signed });
      } catch (e) {
        // Another transaction got in between and this one changed nothing. A demo
        // wallet signs again by itself. A real wallet is never asked twice.
        if (!DEMO[wallet.kind] || tries === 3 || !e.again) throw e;
        await pause(3000);
      }
    }
  } catch (e) {
    toast(plainly(e.message), true);
    return null;
  } finally {
    acting = false;
    say(text);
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
        el('span', { className: 'net', textContent: NAMES[wallet.kind] }),
        el('button', { className: 'small', textContent: 'Disconnect', onclick: () => wallet.disconnect() }));
    } else {
      bar.append(el('button', { className: 'small', textContent: 'Connect wallet', onclick: chooseWallet }));
    }
  };
  wallet.onChange(draw);
  draw();
  document.body.prepend(el('header', { className: 'top' }, el('div', { className: 'wrap' },
    el('a', { className: 'brand', href: '/' }, el('img', { src: '/mark.svg?v=2', alt: '', width: 34, height: 34 }), 'Encore'),
    el('nav', { className: 'main', ariaLabel: 'Main' }, ...links.map(([href, text]) => {
      const a = el('a', { href, textContent: text });
      if (href === current) a.setAttribute('aria-current', 'page');
      return a;
    })),
    el('span', { className: 'net', textContent: config.network }),
    bar)));
  document.body.append(el('footer', {}, el('div', { className: 'wrap' },
    el('p', {}, 'Contract ', el('a', { className: 'mono', href: explorer('contract', config.mandate), textContent: config.mandate, target: '_blank', rel: 'noopener' }), ' on Stellar ' + config.network + '. Encore holds no funds and no keys.'))));
}

/** Every page starts here: connect, draw, then draw again every few seconds. */
async function start(current, main, redraw) {
  try {
    config = await api('/api/config');
  } catch (e) {
    $('#loading')?.remove();
    $('main').prepend(el('p', { className: 'notice gap', role: 'alert', textContent: e.message }));
    return;
  }
  await wallet.restore();
  $('#loading')?.remove();
  frame(current);
  // One slow answer must not leave an empty page: say so, and keep trying.
  const trouble = el('p', { className: 'notice', role: 'alert', hidden: true, style: 'margin-top:20px' });
  $('main').prepend(trouble);
  // Until the server has read the chain once, an empty list means nothing.
  const reading = el('p', { className: 'notice', role: 'status', hidden: true, style: 'margin-top:20px',
    textContent: 'Reading the chain. This server has just started, so lists and numbers may be missing for a moment.' });
  $('main').prepend(reading);
  let synced = false;
  const guarded = (fn) => async () => {
    try {
      if (!synced) reading.hidden = synced = Boolean((await api('/api/stats')).syncedAt);
      await fn();
      trouble.hidden = true;
    } catch (e) {
      trouble.textContent = plainly(e.message);
      trouble.hidden = false;
    }
  };
  wallet.onChange(guarded(redraw || main));
  await guarded(main)();
  // Do not redraw while an action runs or while someone is typing in a table.
  const typing = () => [...document.querySelectorAll('table input')].some((i) => i.value || i === document.activeElement);
  if (redraw) setInterval(() => { if (!acting && !typing()) guarded(redraw)(); }, 6000);
}

/** True when `data` differs from the last call, so an unchanged list keeps its place and its keyboard focus. */
const changed = (data) => {
  // The end of an approval is an estimate that moves a little with every read.
  const text = JSON.stringify(data, (key, value) => (key === 'approval_ends' ? undefined : value));
  const differs = text !== changed.last;
  changed.last = text;
  return differs;
};
