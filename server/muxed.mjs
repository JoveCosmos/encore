// Per-invoice deposit addresses (CAP-84 muxed contract addresses, prefix W).
// A W address is the till's contract id plus a 64-bit invoice number:
// base32(0xb0, 32-byte contract id, id as big-endian u64, crc16-xmodem little-endian).

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const VERSION_CONTRACT = 0x10; // "C"
const VERSION_MUXED_CONTRACT = 0xb0; // "W"

function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('not a Stellar address');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function checked(raw, version, length) {
  if (raw.length !== length || raw[0] !== version) throw new Error('wrong kind of address');
  const body = raw.subarray(0, length - 2);
  const crc = crc16(body);
  if (raw[length - 2] !== (crc & 255) || raw[length - 1] !== crc >>> 8) throw new Error('bad address checksum');
  return body.subarray(1);
}

function seal(version, payload) {
  const body = Uint8Array.from([version, ...payload]);
  const crc = crc16(body);
  return base32Encode(Uint8Array.from([...body, crc & 255, crc >>> 8]));
}

/** The deposit address of invoice `number` on the till contract `till`. */
export function invoiceAddress(till, number) {
  const n = BigInt(number);
  if (n < 0n || n > 0xffffffffffffffffn) throw new Error('invoice number out of range');
  const contractId = checked(base32Decode(till), VERSION_CONTRACT, 35);
  const id = new Uint8Array(8);
  new DataView(id.buffer).setBigUint64(0, n);
  return seal(VERSION_MUXED_CONTRACT, [...contractId, ...id]);
}

/** Split a W address back into its till and invoice number. */
export function parseInvoiceAddress(address) {
  const payload = checked(base32Decode(address), VERSION_MUXED_CONTRACT, 43);
  const number = new DataView(payload.buffer, payload.byteOffset + 32, 8).getBigUint64(0);
  return { till: seal(VERSION_CONTRACT, payload.subarray(0, 32)), number: number.toString() };
}
