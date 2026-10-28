import type {
  AssetAccessResponse,
  AssetDto,
  UploadIntentRequest,
  UploadIntentResponse,
} from '@chakchak/contracts';
import { ASSET_LIMITS } from '@chakchak/contracts';
import { api, ApiError } from './client';

export type UploadProgress = { phase: 'INTENT' | 'UPLOAD' | 'VERIFY'; percent: number };

export class UploadError extends Error {
  constructor(
    message: string,
    readonly assetId?: string,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

/**
 * 업로드 의도 → 저장소 직접 PUT(진행률) → 서버 complete 검증.
 * READY가 아니면 UploadError. 호출자는 '저장 완료'를 complete 응답 뒤에만 표시한다.
 */
export async function uploadAsset(
  kind: UploadIntentRequest['kind'],
  blob: Blob,
  opts: { filename?: string; onProgress?: (p: UploadProgress) => void } = {},
): Promise<AssetDto> {
  const limit = ASSET_LIMITS[kind];
  const mime = blob.type || (kind === 'TEXTBOOK_PDF' ? 'application/pdf' : 'image/png');
  if (!limit.mimes.includes(mime)) throw new UploadError('지원하지 않는 파일 형식입니다.');
  if (blob.size > limit.maxBytes)
    throw new UploadError(`파일이 너무 큽니다. 최대 ${Math.round(limit.maxBytes / 1048576)}MB`);
  opts.onProgress?.({ phase: 'INTENT', percent: 0 });
  const body: UploadIntentRequest = { kind, mime, sizeBytes: blob.size };
  if (opts.filename) body.filename = opts.filename;
  const intent = await api<UploadIntentResponse>('POST', '/assets/upload-intents', body);
  await putWithProgress(intent, blob, (pct) =>
    opts.onProgress?.({ phase: 'UPLOAD', percent: pct }),
  );
  opts.onProgress?.({ phase: 'VERIFY', percent: 100 });
  let dto: AssetDto;
  try {
    dto = await api<AssetDto>('POST', `/assets/${intent.assetId}/complete`);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'FILE_NOT_READY') {
      // 저장소 반영 지연 — 한 번 더
      await new Promise((r) => setTimeout(r, 800));
      dto = await api<AssetDto>('POST', `/assets/${intent.assetId}/complete`);
    } else throw e;
  }
  if (dto.status !== 'READY')
    throw new UploadError(dto.failureReason ?? '파일 검증에 실패했습니다.', dto.id);
  return dto;
}

function putWithProgress(
  intent: UploadIntentResponse,
  blob: Blob,
  onProgress: (pct: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(intent.method, intent.uploadUrl);
    for (const [k, v] of Object.entries(intent.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(Math.round((ev.loaded / ev.total) * 100));
    };
    xhr.onerror = () =>
      reject(new UploadError('저장소에 파일을 올리지 못했습니다. 네트워크를 확인해 주세요.'));
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new UploadError(`저장소 업로드 실패 (${xhr.status})`));
    xhr.send(blob);
  });
}

export function reportAssetFailure(assetId: string, reason: string): Promise<AssetDto> {
  return api<AssetDto>('POST', `/assets/${assetId}/fail`, { reason });
}

const accessCache = new Map<string, { url: string; expiresAt: number }>();

/** 짧은 유효기간 URL. 만료 20초 전까지는 캐시를 쓴다. */
export async function assetUrl(assetId: string, force = false): Promise<string> {
  const hit = accessCache.get(assetId);
  if (!force && hit && hit.expiresAt - Date.now() > 20_000) return hit.url;
  const r = await api<AssetAccessResponse>('GET', `/assets/${assetId}/access`);
  accessCache.set(assetId, { url: r.url, expiresAt: new Date(r.expiresAt).getTime() });
  return r.url;
}
