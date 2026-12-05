// Netlify Functions adapter: Web Request/Response -> the app's (req, res) handler.
import app from './server.mjs';

export default async function handler(request) {
  const u = new URL(request.url);
  const method = request.method || 'GET';
  const headers = Object.fromEntries(request.headers.entries());
  // Keep raw bytes: binary bodies (multipart photo uploads) must never be text-decoded.
  const bodyBuf = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await request.arrayBuffer());
  const req = {
    method,
    url: u.pathname + u.search,
    headers,
    socket: { remoteAddress: headers['x-nf-client-connection-ip'] || headers['x-forwarded-for'] || '0.0.0.0' },
    on(ev, cb) {
      if (ev === 'data' && bodyBuf.length) cb(bodyBuf);
      if (ev === 'end') cb();
      return this;
    },
    destroy() {},
  };
  let status = 200;
  let outHeaders = {};
  let payload = '';
  const res = {
    writeHead(code, hdrs) { status = code || 200; outHeaders = hdrs || {}; return this; },
    end(b) { payload = b == null ? '' : b; },
  };
  await app(req, res);
  const respHeaders = new Headers();
  for (const [k, v] of Object.entries(outHeaders)) {
    if (v == null) continue;
    if (k.toLowerCase() === 'set-cookie') for (const c of [].concat(v)) respHeaders.append('set-cookie', c);
    else respHeaders.set(k, String(v));
  }
  return new Response(payload, { status, headers: respHeaders });
}
