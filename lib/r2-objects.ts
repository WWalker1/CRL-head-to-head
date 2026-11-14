import { createHash, createHmac } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const metrics = { gets: 0, puts: 0, deletes: 0, uploadedBytes: 0, downloadedBytes: 0, failedRequests: 0 };
export const getR2Metrics = () => ({ ...metrics });
export const MAX_OBJECT_BYTES = 2 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
export interface ObjectStore {
  get(key: string): Promise<Buffer>;
  put(key: string, bytes: Buffer): Promise<void>;
  delete(key: string): Promise<void>;
}
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/** Narrow SigV4 implementation: single-object operations, no queries or redirects.
 * Uses Node built-ins so the same module ships in Next and the standalone worker.
 */
export function signObjectRequest(url: URL, method: string, body: Buffer, access: string, secret: string, now = new Date(), region = 'auto') {
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = stamp.slice(0, 8);
  const digest = sha256(body);
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [method, url.pathname, '', 'host:' + url.host + '\n' +
    'x-amz-content-sha256:' + digest + '\n' + 'x-amz-date:' + stamp + '\n', names, digest].join('\n');
  const scope = date + '/' + region + '/s3/aws4_request';
  const key = hmac(hmac(hmac(hmac('AWS4' + secret, date), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n')).digest('hex');
  return {
    'x-amz-date': stamp, 'x-amz-content-sha256': digest,
    authorization: 'AWS4-HMAC-SHA256 Credential=' + access + '/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature,
  };
}

export function encodeSnapshot(value: unknown) {
  const json = Buffer.from(JSON.stringify(value));
  if (json.length > MAX_JSON_BYTES) throw new Error('History snapshot exceeds JSON limit');
  const bytes = gzipSync(json);
  if (bytes.length > MAX_OBJECT_BYTES) throw new Error('History snapshot exceeds object limit');
  return bytes;
}
export function decodeSnapshot(bytes: Buffer, checksum: string): any {
  if (bytes.length > MAX_OBJECT_BYTES || sha256(bytes) !== checksum) throw new Error('History snapshot checksum mismatch');
  return JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_JSON_BYTES }).toString('utf8'));
}

export function createR2Store(env: Record<string, string | undefined> = process.env, request: typeof fetch = fetch): ObjectStore {
  const endpoint = new URL(env.R2_ENDPOINT || 'https://invalid');
  if (endpoint.protocol !== 'https:' || !/^[a-z0-9]+(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.port || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('Invalid R2 endpoint');
  }
  const bucket = env.R2_BUCKET || '';
  const access = env.R2_ACCESS_KEY_ID || '';
  const secret = env.R2_SECRET_ACCESS_KEY || '';
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !access || !secret) throw new Error('Missing R2 server configuration');
  async function send(method: 'GET' | 'PUT' | 'DELETE', key: string, body: Buffer = Buffer.alloc(0)) {
    if (!/^history-v1\/[a-zA-Z0-9/_-]+\.json\.gz$/.test(key) || key.includes('..')) throw new Error('Invalid history object key');
    const url = new URL('/' + encode(bucket) + '/' + key.split('/').map(encode).join('/'), endpoint);
    // Never log signed URLs, credentials, response bodies, or player payloads.
    if (method === 'GET') metrics.gets++;
    if (method === 'PUT') { metrics.puts++; metrics.uploadedBytes += body.length; }
    if (method === 'DELETE') metrics.deletes++;
    let response: Response;
    try { response = await request(url, {
      method, headers: signObjectRequest(url, method, body, access, secret),
      body: method === 'PUT' ? new Uint8Array(body) : undefined,
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
    }); } catch { metrics.failedRequests++; throw new Error('R2 ' + method + ' request unavailable'); }
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) {
      metrics.failedRequests++;
      await response.body?.cancel();
      throw new Error('R2 ' + method + ' failed (' + response.status + ')');
    }
    if (method !== 'GET') { await response.body?.cancel(); return Buffer.alloc(0); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty R2 response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_OBJECT_BYTES) throw new Error('R2 response exceeds object limit');
        chunks.push(next.value);
      }
    } finally { await reader.cancel(); }
    metrics.downloadedBytes += size;
    return Buffer.concat(chunks);
  }
  return {
    get: key => send('GET', key),
    put: async (key, bytes) => { if (bytes.length > MAX_OBJECT_BYTES) throw new Error('R2 upload too large'); await send('PUT', key, bytes); },
    delete: async key => { await send('DELETE', key); },
  };
}
