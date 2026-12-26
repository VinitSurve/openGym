// Zero-dependency WebCrypto RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push sender.
import { fromBase64Url, toBase64Url, randomBytes } from './crypto.js';
import { pushEndpointError } from './net-guard.js';

const enc = new TextEncoder();

function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBytes));
}

async function vapidJwt({ endpoint, subject, publicKey, privateKey }) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const header = toBase64Url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(enc.encode(JSON.stringify({ aud, exp, sub: subject })));
  const input = `${header}.${payload}`;

  const rawPub = fromBase64Url(publicKey);
  if (rawPub.length !== 65 || rawPub[0] !== 0x04) throw new Error('invalid VAPID public key');
  const x = toBase64Url(rawPub.subarray(1, 33));
  const y = toBase64Url(rawPub.subarray(33, 65));
  const jwk = { kty: 'EC', crv: 'P-256', x, y, d: privateKey };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(input)));
  return `${input}.${toBase64Url(sig)}`;
}

export async function encryptWebPushPayload(subscription, payloadText) {
  const uaPubBytes = fromBase64Url(subscription.keys.p256dh);
  const authSecret = fromBase64Url(subscription.keys.auth);
  if (uaPubBytes.length !== 65 || uaPubBytes[0] !== 0x04) throw new Error('invalid p256dh key');
  if (authSecret.length < 16) throw new Error('invalid auth secret');

  const uaKey = await crypto.subtle.importKey('raw', uaPubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const asPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asPair.publicKey));
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asPair.privateKey, 256));

  const salt = randomBytes(16);
  const prkKey = await hmacSha256(authSecret, sharedSecret);
  const keyInfo = concatBytes(enc.encode('WebPush: info\x00'), uaPubBytes, asPubBytes);
  const ikm = await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([1])));

  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(enc.encode('Content-Encoding: aes128gcm\x00'), new Uint8Array([1])))).subarray(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(enc.encode('Content-Encoding: nonce\x00'), new Uint8Array([1])))).subarray(0, 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const plaintext = concatBytes(enc.encode(payloadText), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plaintext));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const header = concatBytes(salt, rs, new Uint8Array([asPubBytes.length]), asPubBytes);
  return concatBytes(header, ciphertext);
}

export async function sendWebPushNotification(subscription, payloadObj, vapid) {
  const err = pushEndpointError(subscription?.endpoint);
  if (err) throw Object.assign(new Error(err), { statusCode: 400 });

  const bodyBytes = await encryptWebPushPayload(subscription, JSON.stringify(payloadObj));
  const jwt = await vapidJwt({
    endpoint: subscription.endpoint,
    subject: vapid.subject,
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
  });

  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: '2419200',
      Urgency: 'high',
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
    },
    body: bodyBytes,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`Push HTTP ${res.status}: ${text}`), { statusCode: res.status, body: text });
  }
  return { status: res.status };
}
