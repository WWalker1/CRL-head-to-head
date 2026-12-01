import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { ProxyAgent } from 'proxy-agent';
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

type S3Transport = { send(command: any, options?: any): Promise<any> };
let cached: { key: string; store: ObjectStore; client: S3Client } | undefined;
export function createR2Store(env: Record<string, string | undefined> = process.env, transport?: S3Transport): ObjectStore {
  const endpoint = new URL(env.R2_ENDPOINT || 'https://invalid');
  if (endpoint.protocol !== 'https:' || !/^[a-z0-9]+(?:\.(?:eu|us|fedramp))?\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.port || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('Invalid R2 endpoint');
  }
  const bucket = env.R2_BUCKET || '';
  const access = env.R2_ACCESS_KEY_ID || '';
  const secret = env.R2_SECRET_ACCESS_KEY || '';
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !access || !secret) throw new Error('Missing R2 server configuration');
  const cacheKey = sha256(JSON.stringify([endpoint.href, bucket, access, secret]));
  if (!transport && env === process.env && cached?.key === cacheKey) return cached.store;
  const client = transport || new S3Client({
    endpoint: endpoint.href, region: 'auto', forcePathStyle: true, maxAttempts: 1,
    // The SDK's default agent ignores HTTPS_PROXY. Honor the environment's
    // configured proxy and NO_PROXY; connect directly when none applies.
    requestHandler: new NodeHttpHandler({ httpsAgent: new ProxyAgent({ keepAlive: true }) }),
    // Verify our own SHA-256 on every snapshot; avoid optional AWS-only checksum behavior.
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: access, secretAccessKey: secret },
  });
  async function send(method: 'GET' | 'PUT' | 'DELETE', key: string, body: Buffer = Buffer.alloc(0)) {
    if (!/^history-v1\/[a-zA-Z0-9/_-]+\.json\.gz$/.test(key) || key.includes('..')) throw new Error('Invalid history object key');
    if (method === 'GET') metrics.gets++;
    if (method === 'PUT') { metrics.puts++; metrics.uploadedBytes += body.length; }
    if (method === 'DELETE') metrics.deletes++;
    const args = { Bucket: bucket, Key: key };
    const command = method === 'GET' ? new GetObjectCommand(args) : method === 'DELETE' ? new DeleteObjectCommand(args)
      : new PutObjectCommand({ ...args, Body: body, ContentType: 'application/gzip', StorageClass: 'STANDARD' });
    let response;
    try {
      response = await client.send(command, { abortSignal: AbortSignal.timeout(10000) });
    } catch (error: any) {
      if (method === 'DELETE' && error?.$metadata?.httpStatusCode === 404) return Buffer.alloc(0);
      metrics.failedRequests++;
      const status = Number(error?.$metadata?.httpStatusCode);
      const code = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error?.code) ? error.code : undefined;
      throw new Error('R2 ' + method + ' failed' + (Number.isInteger(status) ? ' (' + status + ')' : code ? ' (' + code + ')' : ''));
    }
    if (method !== 'GET') return Buffer.alloc(0);
    if (!response.Body || response.ContentLength > MAX_OBJECT_BYTES) {
      response.Body?.destroy?.();
      throw new Error('Invalid or oversized R2 response');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response.Body) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_OBJECT_BYTES) throw new Error('R2 response exceeds object limit');
        chunks.push(bytes);
      }
    } finally { response.Body.destroy?.(); }
    metrics.downloadedBytes += size;
    return Buffer.concat(chunks);
  }
  const store: ObjectStore = {
    get: key => send('GET', key),
    put: async (key, bytes) => { if (bytes.length > MAX_OBJECT_BYTES) throw new Error('R2 upload too large'); await send('PUT', key, bytes); },
    delete: async key => { await send('DELETE', key); },
  };
  if (!transport && env === process.env) {
    cached?.client.destroy();
    cached = { key: cacheKey, store, client: client as S3Client };
  }
  return store;
}
