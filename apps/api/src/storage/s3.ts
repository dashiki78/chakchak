import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Env } from '../config/env.js';

export const UPLOAD_URL_TTL_SEC = 5 * 60;
export const ACCESS_URL_TTL_SEC = 2 * 60;

/**
 * private 객체 저장소(S3 호환) 접근. 버킷은 공개하지 않고 짧은 presigned URL만 발급한다(04 §6).
 * 서버 내부 호출(HEAD·스트리밍 검증)은 S3_ENDPOINT, 브라우저용 URL 서명은 S3_PUBLIC_ENDPOINT(없으면 동일)를 쓴다.
 */
export class ObjectStorage {
  private readonly internal: S3Client;
  private readonly signer: S3Client;
  readonly bucket: string;

  constructor(private readonly env: Env) {
    const mk = (endpoint: string) =>
      new S3Client({
        endpoint,
        region: env.S3_REGION,
        forcePathStyle: true,
        credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
      });
    this.internal = mk(env.S3_ENDPOINT);
    this.signer = env.S3_PUBLIC_ENDPOINT ? mk(env.S3_PUBLIC_ENDPOINT) : this.internal;
    this.bucket = env.S3_BUCKET;
  }

  /** 버킷 생성(있으면 무시)과 브라우저 직접 업로드용 CORS 설정. 로컬 개발·테스트에서 호출한다. */
  async ensureBucket(allowedOrigins: string[]): Promise<void> {
    try {
      await this.internal.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (e) {
      const name = (e as { name?: string }).name ?? '';
      if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(name)) throw e;
    }
    await this.internal.send(
      new PutBucketCorsCommand({
        Bucket: this.bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: allowedOrigins,
              AllowedMethods: ['GET', 'PUT', 'HEAD'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'],
              MaxAgeSeconds: 300,
            },
          ],
        },
      }),
    );
  }

  async presignPut(
    key: string,
    mime: string,
    expiresIn = UPLOAD_URL_TTL_SEC,
  ): Promise<{ url: string; headers: Record<string, string>; expiresAt: Date }> {
    const url = await getSignedUrl(
      this.signer,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mime }),
      { expiresIn },
    );
    return {
      url,
      headers: { 'Content-Type': mime },
      expiresAt: new Date(Date.now() + expiresIn * 1000),
    };
  }

  async presignGet(
    key: string,
    expiresIn = ACCESS_URL_TTL_SEC,
  ): Promise<{ url: string; expiresAt: Date }> {
    const url = await getSignedUrl(
      this.signer,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  async head(key: string): Promise<{ size: number; contentType: string | undefined } | null> {
    try {
      const r = await this.internal.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: r.ContentLength ?? 0, contentType: r.ContentType };
    } catch (e) {
      const meta = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (meta.name === 'NotFound' || meta.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  /** 객체를 스트리밍으로 읽어 sha256과 선두 바이트(매직 넘버 판정용)를 돌려준다. 메모리에 전체를 올리지 않는다. */
  async inspect(key: string): Promise<{ sha256: string; head: Buffer; size: number }> {
    const r = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = r.Body as Readable;
    const hash = createHash('sha256');
    let head = Buffer.alloc(0);
    let size = 0;
    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      hash.update(buf);
      size += buf.length;
      if (head.length < 16) head = Buffer.concat([head, buf]).subarray(0, 16);
    }
    return { sha256: hash.digest('hex'), head, size };
  }

  /** 서버 측 업로드 (시드·테스트용) */
  async put(key: string, body: Buffer, mime: string): Promise<void> {
    await this.internal.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: mime }),
    );
  }

  async delete(key: string): Promise<void> {
    await this.internal.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

export function objectKeyFor(academyId: string, kind: string, assetId: string, mime: string) {
  const ext =
    mime === 'application/pdf'
      ? 'pdf'
      : mime === 'image/png'
        ? 'png'
        : mime === 'image/jpeg'
          ? 'jpg'
          : mime === 'video/mp4'
            ? 'mp4'
            : 'bin';
  return `academies/${academyId}/${kind.toLowerCase()}/${assetId}.${ext}`;
}

/** 파일 종류별 매직 넘버 검사. 서버는 본문을 렌더하지 않으므로 암호 PDF는 여기서 판정할 수 없다(10 §8). */
export function magicMatches(mime: string, head: Buffer): boolean {
  if (mime === 'application/pdf') return head.subarray(0, 5).toString('latin1') === '%PDF-';
  if (mime === 'image/png')
    return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (mime === 'image/jpeg') return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8;
  // MP4/ISO BMFF: 4바이트 박스 크기 뒤에 'ftyp'
  if (mime === 'video/mp4')
    return head.length >= 8 && head.subarray(4, 8).toString('latin1') === 'ftyp';
  // WebM/Matroska: EBML 헤더
  if (mime === 'video/webm')
    return head.length >= 4 && head.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'));
  return true;
}
