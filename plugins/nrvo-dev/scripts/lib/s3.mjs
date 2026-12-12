// A small dependency-free S3 client (SigV4, path-style): just what the fixture build and the
// worktree stacks need (create a bucket, check it exists, copy objects in and out, remove it).

import { createHash, createHmac } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const enc = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// Returns the headers to send (host is added by fetch from the URL).
export function signRequest({ method, url, key, secret, region, body, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const path =
    url.pathname
      .split('/')
      .map((s) => enc(decodeURIComponent(s)))
      .join('/') || '/';
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    path,
    query,
    ...names.map((n) => `${n}:${headers[n]}`),
    '',
    names.join(';'),
    payloadHash,
  ].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let k = hmac(`AWS4${secret}`, day);
  for (const part of [region, 's3', 'aws4_request']) k = hmac(k, part);
  const signature = createHmac('sha256', k).update(toSign).digest('hex');
  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

const unxml = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export function makeS3({ endpoint, key, secret, region = 'us-east-1' }) {
  const base = endpoint.replace(/\/+$/, '');
  async function call(
    method,
    bucket,
    objectKey,
    { query = {}, body = Buffer.alloc(0), ok = [200] } = {},
  ) {
    const path = bucket ? `/${bucket}${objectKey === undefined ? '' : `/${objectKey}`}` : '/';
    const url = new URL(base + path.split('/').map(encodeURIComponent).join('/'));
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: signRequest({ method, url, key, secret, region, body }),
      body: method === 'PUT' || method === 'POST' ? body : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!ok.includes(res.status))
      throw new Error(
        `s3 ${method} ${path}: HTTP ${res.status} ${buf.toString('utf8').slice(0, 200)}`,
      );
    return { status: res.status, body: buf };
  }
  return {
    // True only when the endpoint answers and accepts the credentials (a ListBuckets call).
    async reachable() {
      try {
        await call('GET', '', undefined, { ok: [200] });
        return true;
      } catch {
        return false;
      }
    },
    // HEAD bucket: true on 200, false on 404 (anything else throws).
    async exists(bucket) {
      return (await call('HEAD', bucket, undefined, { ok: [200, 404] })).status === 200;
    },
    async createBucket(bucket) {
      await call('PUT', bucket, undefined, { ok: [200, 409] });
    },
    async list(bucket, prefix = '') {
      const keys = [];
      let token;
      for (;;) {
        const query = {
          'list-type': '2',
          ...(prefix ? { prefix } : {}),
          ...(token ? { 'continuation-token': token } : {}),
        };
        const { body, status } = await call('GET', bucket, undefined, { query, ok: [200, 404] });
        if (status === 404) return [];
        const xml = body.toString('utf8');
        for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(unxml(m[1]));
        const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
        if (!next || !/<IsTruncated>true<\/IsTruncated>/.test(xml)) return keys;
        token = unxml(next[1]);
      }
    },
    async get(bucket, objectKey) {
      return (await call('GET', bucket, objectKey)).body;
    },
    async put(bucket, objectKey, body) {
      await call('PUT', bucket, objectKey, { body });
    },
    async del(bucket, objectKey) {
      await call('DELETE', bucket, objectKey, { ok: [200, 204, 404] });
    },
    async deleteBucket(bucket) {
      for (const k of await this.list(bucket)) await this.del(bucket, k);
      await call('DELETE', bucket, undefined, { ok: [200, 204, 404] });
    },
  };
}
