// Browser walk: drives headless Chrome (google-chrome on the PATH) over the debugging pipe.
// separate browser profiles walk through the pages on testnet.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const BASE = process.env.ENCORE_URL || 'http://127.0.0.1:8930';
const SHOTS = process.env.ENCORE_SHOTS || join(tmpdir(), 'encore-shots');
mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'encore-walk-'));
// Everything Chrome writes stays in this one folder, which is deleted at the end.
mkdirSync(join(dir, 'tmp'));
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-pipe', `--user-data-dir=${dir}`, '--window-size=1280,900'], { env: { ...process.env, TMPDIR: join(dir, 'tmp') }, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
let seq = 0, buf = '';
const waiting = new Map(); const logs = [];
chrome.stdio[4].on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
  if (m.id && waiting.has(m.id)) { const [res, rej] = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') logs.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
  else if (m.method === 'Runtime.exceptionThrown') logs.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)); } });
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, [res, rej]); chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0'); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function page(url, width = 1280) {
  const { browserContextId } = await send('Target.createBrowserContext');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId); await send('Page.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 }, sessionId);
  const p = {
    go: async (u) => { await send('Page.navigate', { url: u.startsWith('http') ? u : BASE + u }, sessionId); await sleep(2500); },
    run: async (expr) => { const r = await send('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; },
    shot: async (name) => { const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: await p.run('return {x:0,y:0,width:document.documentElement.scrollWidth,height:Math.min(document.documentElement.scrollHeight,2600),scale:1}') }, sessionId); writeFileSync(join(SHOTS, name + '.png'), Buffer.from(data, 'base64')); },
    until: async (what, expr, s = 90) => { for (let i = 0; i < s; i += 2) { const v = await p.run('return ' + expr); if (v) return v; await sleep(2000); } throw new Error('timed out: ' + what); },
  };
  await p.go(url); return p;
}
let failed = false;
try {
  const m = await page('/merchant');
  await m.shot('01-merchant-signed-out');
  await m.run(`await wallet.connect('demo')`);
  await m.until('till button', `!document.querySelector('#openTill').hidden`);
  await m.run(`document.querySelector('#openTill').click()`);
  await m.until('invoice form', `!document.querySelector('#invForm').hidden`);
  const M = await m.run('return wallet.address');
  console.log('merchant', M);
  const subLink = await m.run(`const f=document.querySelector('#subForm'); f.amount.value='4.50'; f.token.value='XLM'; f.period.value='60'; f.label.value='Pro plan'; f.requestSubmit(); await new Promise(r=>setTimeout(r,300)); return document.querySelector('#subLink .mono').textContent`);
  const invLink = await m.run(`const f=document.querySelector('#invForm'); f.amount.value='12.25'; f.token.value='XLM'; f.label.value='Order 118'; f.requestSubmit(); await new Promise(r=>setTimeout(r,300)); return document.querySelector('#invLink .mono').textContent`);
  console.log(subLink, '\n', invLink);

  const c = await page(subLink);
  await c.shot('02-subscribe-signed-out');
  await c.run(`await wallet.connect('demo')`);
  await c.until('subscribe button', `document.querySelector('.ticket button.primary')?.textContent==='Subscribe'`);
  await c.shot('03-subscribe');
  await c.run(`document.querySelector('.ticket button.primary').click()`);
  await c.until('redirect to account', `location.pathname==='/account' && document.querySelector('#list .card')`, 60);
  await c.shot('04-account');
  await c.go(invLink);
  await c.until('invoice ticket', `document.querySelector('.qr img')`);
  await c.shot('05-invoice');
  await c.run(`[...document.querySelectorAll('.ticket button.primary')].pop().click()`);
  await c.until('paid', `document.querySelector('.notice.good')?.textContent`, 90);
  await c.shot('06-invoice-paid');
  console.log('invoice status:', await c.run(`return document.querySelector('.notice.good').textContent`));
  // a budget for the merchant, then the merchant draws
  await c.go('/account');
  await c.run(`const f=document.querySelector('#budgetForm'); f.payee.value='${M}'; f.cap.value='2'; f.token.value='XLM'; f.requestSubmit(f.querySelector('button'));`);
  await c.until('budget card', `document.querySelectorAll('#list .card').length>=2`, 60);
  await m.until('keeper second charge + budget row', `document.querySelector('#budgets tbody tr') && Number(document.querySelector('#subs tbody tr td:nth-child(5)')?.textContent)>=2`, 150);
  await m.run(`const r=document.querySelector('#budgets tbody tr'); r.querySelector('input').value='1.5'; r.querySelector('button').click()`);
  await m.until('draw shown', `document.querySelector('#budgets tbody tr td:nth-child(5)')?.textContent.startsWith('1.5')`, 60);
  await m.until('payment row', `document.querySelector('#payments tbody tr')`, 60);
  await m.shot('07-merchant');
  await c.go('/account'); await c.shot('08-account-full');
  await c.run(`[...document.querySelectorAll('#list .card')].find(x=>x.textContent.includes('Subscription')).querySelector('button:last-child').click()`);
  await c.until('cancelled', `document.querySelector('#list')?.textContent.includes('Cancelled')`, 60);
  const h = await page('/'); await sleep(1500); await h.shot('09-home');
  const ph = await page('/', 390); await sleep(1500); await ph.shot('10-home-phone');
  const pm = await page(invLink, 390); await sleep(2500); await pm.shot('11-invoice-phone');
  console.log('PASS');
} catch (e) { failed = true; console.log('FAIL', e.message); }
console.log(logs.slice(0, 15).join('\n'));
const gone = new Promise((done) => chrome.once('exit', done));
send('Browser.close').catch(() => {});
await Promise.race([gone, sleep(5000)]);
chrome.kill('SIGKILL');
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
