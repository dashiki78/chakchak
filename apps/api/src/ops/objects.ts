/**
 * private 객체 저장소 백업·복원 (04 §8, OPS-01).
 *   tsx src/ops/objects.ts backup  <dir>   버킷의 모든 객체를 <dir>/objects/<key>로 내려받고 manifest.json(키·크기·ETag)을 쓴다
 *   tsx src/ops/objects.ts restore <dir>   manifest의 객체를 (없거나 ETag가 다른 것만) 버킷으로 올린다
 *   tsx src/ops/objects.ts verify  <dir>   manifest와 버킷을 대조해 빠진·다른 객체 수를 출력한다 (복원 확인)
 * DB 덤프와 같은 시점에 받아야 블록·필기·이미지의 일관성이 맞는다 (scripts/backup.sh가 순서를 맡는다).
 */
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { loadEnv } from '../config/env.js';

interface ManifestEntry {
  key: string;
  size: number;
  etag: string | null;
  sha256: string;
}

const env = loadEnv();
const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  forcePathStyle: true,
  credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
});
const bucket = env.S3_BUCKET;

async function listAll(): Promise<{ Key: string; Size: number; ETag: string | null }[]> {
  const out: { Key: string; Size: number; ETag: string | null }[] = [];
  let token: string | undefined;
  do {
    const r = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 }),
    );
    for (const o of r.Contents ?? [])
      if (o.Key) out.push({ Key: o.Key, Size: o.Size ?? 0, ETag: o.ETag ?? null });
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function readBody(body: unknown): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of body as Readable) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function backup(dir: string) {
  const objects = await listAll();
  const root = path.join(dir, 'objects');
  mkdirSync(root, { recursive: true });
  const manifest: ManifestEntry[] = [];
  for (const o of objects) {
    const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.Key }));
    const buf = await readBody(r.Body);
    const file = path.join(root, o.Key);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, buf);
    manifest.push({ key: o.Key, size: buf.length, etag: o.ETag, sha256: sha(buf) });
  }
  writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ bucket, takenAt: new Date().toISOString(), objects: manifest }, null, 2),
  );
  console.log(`objects backup: ${manifest.length}개 → ${root}`);
}

function readManifest(dir: string): ManifestEntry[] {
  const p = path.join(dir, 'manifest.json');
  if (!existsSync(p)) throw new Error(`manifest.json이 없습니다: ${dir}`);
  return (JSON.parse(readFileSync(p, 'utf8')) as { objects: ManifestEntry[] }).objects;
}

async function verify(dir: string): Promise<{ missing: string[]; different: string[] }> {
  const manifest = readManifest(dir);
  const missing: string[] = [];
  const different: string[] = [];
  for (const m of manifest) {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: m.key }));
      const buf = await readBody(r.Body);
      if (sha(buf) !== m.sha256) different.push(m.key);
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') missing.push(m.key);
      else throw e;
    }
  }
  console.log(
    `objects verify: manifest ${manifest.length}개, 빠짐 ${missing.length}, 내용 다름 ${different.length}`,
  );
  return { missing, different };
}

async function restore(dir: string) {
  const manifest = readManifest(dir);
  let uploaded = 0;
  for (const m of manifest) {
    let same = false;
    try {
      const h = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: m.key }));
      same = (h.ContentLength ?? -1) === m.size;
      if (same) {
        const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: m.key }));
        same = sha(await readBody(r.Body)) === m.sha256;
      }
    } catch {
      same = false;
    }
    if (same) continue;
    const buf = readFileSync(path.join(dir, 'objects', m.key));
    if (sha(buf) !== m.sha256) throw new Error(`백업 파일이 manifest와 다릅니다: ${m.key}`);
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: m.key, Body: buf }));
    uploaded += 1;
  }
  console.log(
    `objects restore: ${uploaded}개 올림 (나머지 ${manifest.length - uploaded}개는 동일)`,
  );
}

const [cmd, dir] = process.argv.slice(2);
if (!cmd || !dir || !['backup', 'restore', 'verify'].includes(cmd)) {
  console.error('사용법: tsx src/ops/objects.ts backup|restore|verify <dir>');
  process.exit(2);
}
const run = cmd === 'backup' ? backup(dir) : cmd === 'restore' ? restore(dir) : verify(dir);
run.then(
  async (r) => {
    if (cmd === 'verify' && r && (r.missing.length || r.different.length)) process.exit(1);
    process.exit(0);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
