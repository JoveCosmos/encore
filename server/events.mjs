// Reading events page by page, apart from the rest so it can be tested alone.

const PAGE = 200;

/**
 * Every event matching `filters` in ledgers `from` to `to`, both included.
 *
 * The RPC scans a bounded span of ledgers per request (10,000 on the public
 * testnet RPC) and answers with a cursor even when it found nothing, so the
 * loop runs until the cursor has passed `to`, not until a page comes back
 * short. A full page that ends inside `to` may have more behind it. Events
 * past `to` are left for the next pass, which starts there.
 *
 * The public RPC is several nodes. When the one that answers has not seen `to`
 * yet the cursor stands still: this waits for it, and throws rather than skip
 * ledgers nobody has read.
 */
export async function eventsBetween(getEvents, from, to, filters, wait = () => new Promise((r) => setTimeout(r, 1500))) {
  const out = [];
  // The end is exclusive, and only the first request may name it.
  let request = { startLedger: from, endLedger: to + 1, filters, limit: PAGE };
  for (let stalls = 0; ;) {
    const page = await getEvents(request);
    out.push(...page.events.filter((e) => e.ledger <= to));
    const reached = Number(BigInt(page.cursor.split('-')[0]) >> 32n);
    if (reached > to || (reached === to && page.events.length < PAGE)) return out;
    if (page.cursor === request.cursor) {
      if (++stalls > 5) throw new Error('The Stellar RPC is behind. Trying again.');
      await wait();
    }
    request = { cursor: page.cursor, filters, limit: PAGE };
  }
}
