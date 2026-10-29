import { z } from 'zod';

/** 05의 assets.kind. M1에서는 TEXTBOOK_PDF, PROBLEM_CROP, ANSWER_IMAGE만 업로드를 허용한다. */
export const AssetKind = z.enum([
  'TEXTBOOK_PDF',
  'PROBLEM_CROP',
  'ANSWER_IMAGE',
  'VIDEO',
  'INK_SNAPSHOT',
]);
export type AssetKind = z.infer<typeof AssetKind>;

export const AssetStatus = z.enum(['UPLOADING', 'READY', 'FAILED']);
export type AssetStatus = z.infer<typeof AssetStatus>;

export const MB = 1024 * 1024;

/** 종류별 허용 MIME과 최대 크기(06 §6 명시적 한도). 초과는 오류이며 잘라 저장하지 않는다. */
export const ASSET_LIMITS: Record<AssetKind, { mimes: readonly string[]; maxBytes: number }> = {
  TEXTBOOK_PDF: { mimes: ['application/pdf'], maxBytes: 80 * MB },
  PROBLEM_CROP: { mimes: ['image/png', 'image/jpeg'], maxBytes: 10 * MB },
  ANSWER_IMAGE: { mimes: ['image/png', 'image/jpeg'], maxBytes: 10 * MB },
  VIDEO: { mimes: ['video/mp4', 'video/webm'], maxBytes: 500 * MB },
  INK_SNAPSHOT: { mimes: ['image/png'], maxBytes: 10 * MB },
};

/** 업로드 의도를 받는 종류. 스냅샷은 서버가 만든다. 영상은 M3-2부터. */
export const UPLOADABLE_KINDS_M1 = [
  'TEXTBOOK_PDF',
  'PROBLEM_CROP',
  'ANSWER_IMAGE',
  'VIDEO',
] as const;

export const UploadIntentRequest = z.object({
  kind: z.enum(UPLOADABLE_KINDS_M1),
  mime: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive(),
  filename: z.string().trim().min(1).max(200).optional(),
});
export type UploadIntentRequest = z.infer<typeof UploadIntentRequest>;

export interface UploadIntentResponse {
  assetId: string;
  method: 'PUT';
  uploadUrl: string;
  /** 업로드 시 그대로 보내야 하는 헤더. 서명에 포함된다. */
  headers: Record<string, string>;
  expiresAt: string;
}

export interface AssetDto {
  id: string;
  kind: AssetKind;
  mime: string;
  sizeBytes: number;
  status: AssetStatus;
  failureReason: string | null;
  createdAt: string;
}

export const AssetFailRequest = z.object({
  reason: z.string().trim().min(1).max(300),
});
export type AssetFailRequest = z.infer<typeof AssetFailRequest>;

export interface AssetAccessResponse {
  url: string;
  expiresAt: string;
  mime: string;
}
