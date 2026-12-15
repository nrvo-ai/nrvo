// Short upload URLs for wiki page bodies (wiki.createUpload, #425): `PUT /api/wiki-uploads/<id>`
// with the Markdown file as the body, e.g. `curl -sfT recap.md <url>`. A file transfer like the
// exports, not an op: agents run it from a shell, which has no AutoLogger sign-in, so the upload
// id (an unguessable slot that wiki.createUpload created) is the credential, as a presigned URL's
// signature would be. The body is stored where the save (bodyUploadId / appendUploadId) reads it.

import { putObjectBody } from '@nrvo/kernel-pg/storage';
import { and, eq, gt } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, schema } from '../db/client.ts';
import { WIKI_UPLOAD_MAX_BYTES, WIKI_UPLOAD_ROUTE } from '../storageKeys.ts';

export const uploadRoutes = new Hono();

const fail = (code: string, message: string) => ({ ok: false, error: { code, message } });

uploadRoutes.put(`${WIKI_UPLOAD_ROUTE}/:uploadId`, async (c) => {
  const uploadId = c.req.param('uploadId');
  const [slot] = /^wup_[0-9a-z]+$/.test(uploadId)
    ? await db
        .select({ objectKey: schema.wikiUploads.objectKey })
        .from(schema.wikiUploads)
        .where(
          and(eq(schema.wikiUploads.id, uploadId), gt(schema.wikiUploads.expiresAt, new Date())),
        )
    : [];
  if (!slot)
    return c.json(
      fail(
        'not_found',
        'No such upload, or it expired (2 hours) or was already used by a save: call wiki_createUpload again.',
      ),
      404,
    );
  const declared = Number(c.req.header('content-length') ?? Number.NaN);
  const tooLarge = () =>
    c.json(fail('bad_request', `The file is larger than ${WIKI_UPLOAD_MAX_BYTES} bytes.`), 413);
  if (declared > WIKI_UPLOAD_MAX_BYTES) return tooLarge();
  // Read at most the limit, also when the length is not declared (chunked).
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = c.req.raw.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > WIKI_UPLOAD_MAX_BYTES) {
      await reader.cancel();
      return tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  await putObjectBody(slot.objectKey, body, 'text/markdown');
  return c.json({ ok: true, data: { uploadId, bytes: size } });
});
