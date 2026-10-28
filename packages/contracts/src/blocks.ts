import { z } from 'zod';

export const BlockKind = z.enum(['CONCEPT', 'VIDEO', 'SINGLE_PROBLEM', 'INDEPENDENT_SET']);
export type BlockKind = z.infer<typeof BlockKind>;

export const BlockVersionStatus = z.enum(['DRAFT', 'PUBLISHED']);
export type BlockVersionStatus = z.infer<typeof BlockVersionStatus>;

export const AnswerStatus = z.enum(['EMPTY', 'DRAFT', 'FIXED']);
export type AnswerStatus = z.infer<typeof AnswerStatus>;

export const AnswerMode = z.enum(['HANDWRITTEN', 'TEACHER_DIRECT']);
export type AnswerMode = z.infer<typeof AnswerMode>;

export const UnitKind = z.enum(['PROBLEM', 'PAGE', 'GROUP']);
export type UnitKind = z.infer<typeof UnitKind>;

export const Rotation = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
export type Rotation = z.infer<typeof Rotation>;

/** 회전된 페이지 좌상단 기준 정규화 사각형. 06 §3. */
export const NormalizedRect = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  })
  .refine((r) => r.x + r.width <= 1 + 1e-9 && r.y + r.height <= 1 + 1e-9, {
    message: '사각형이 페이지 밖으로 나갑니다.',
  });
export type NormalizedRect = z.infer<typeof NormalizedRect>;

export const CropBlockRequest = z.object({
  textbookVersionId: z.uuid(),
  pageIndex: z.number().int().nonnegative(),
  rotation: Rotation,
  rect: NormalizedRect,
  viewportConvention: z.literal('rotated-page-top-left'),
  cropAssetId: z.uuid(),
  /** 크롭 이미지 픽셀 크기 = 필기 논리 좌표계 */
  imageWidth: z.number().int().positive().max(8000),
  imageHeight: z.number().int().positive().max(8000),
  title: z.string().trim().min(1).max(120),
  printedPageLabel: z.string().trim().max(20).optional(),
});
export type CropBlockRequest = z.infer<typeof CropBlockRequest>;

export const UpdateDraftRequest = z.object({
  title: z.string().trim().min(1).max(120),
  expectedRevision: z.number().int().nonnegative(),
});
export type UpdateDraftRequest = z.infer<typeof UpdateDraftRequest>;

export const SetUnitAnswerRequest = z.object({
  mode: AnswerMode,
});
export type SetUnitAnswerRequest = z.infer<typeof SetUnitAnswerRequest>;

export const PublishBlockRequest = z.object({
  expectedRevision: z.number().int().nonnegative(),
});
export type PublishBlockRequest = z.infer<typeof PublishBlockRequest>;

export const BlockListQuery = z.object({
  kind: BlockKind.optional(),
  status: BlockVersionStatus.optional(),
  textbookId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
});
export type BlockListQuery = z.infer<typeof BlockListQuery>;

export interface UnitAnswerDto {
  status: AnswerStatus;
  inkDocumentId: string | null;
  layerId: string | null;
  answerVersion: number | null;
  /** 저장된 획이 하나 이상 있는지 (삭제되지 않은 획 기준) */
  hasStrokes: boolean;
}

export interface UnitDto {
  id: string;
  ordinal: number;
  label: string;
  unitKind: UnitKind;
  backgroundAssetId: string | null;
  logicalWidth: number;
  logicalHeight: number;
  answerMode: AnswerMode;
  answer: UnitAnswerDto;
}

export interface BlockSourceDto {
  problemSourceId: string;
  stableProblemId: string;
  textbookId: string;
  textbookTitle: string;
  textbookVersionId: string;
  textbookVersion: number;
  pageIndex: number;
  printedPageLabel: string | null;
  rotation: Rotation;
  rect: NormalizedRect;
}

export interface BlockVersionDto {
  id: string;
  templateId: string;
  kind: BlockKind;
  title: string;
  version: number;
  status: BlockVersionStatus;
  revision: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  source: BlockSourceDto | null;
  units: UnitDto[];
  /** 같은 템플릿의 다른 버전 (최신순) */
  otherVersions: { id: string; version: number; status: BlockVersionStatus }[];
}

export interface BlockListItemDto {
  templateId: string;
  kind: BlockKind;
  title: string;
  /** 최신 버전(초안이 있으면 초안, 없으면 최신 게시) */
  latestVersion: {
    id: string;
    version: number;
    status: BlockVersionStatus;
    publishedAt: string | null;
    updatedAt: string;
  };
  /** 최신 게시 버전. 초안만 있으면 null */
  publishedVersionId: string | null;
  thumbnailAssetId: string | null;
  answerSummary: { total: number; ready: number; teacherDirect: number };
  source: { textbookId: string; textbookTitle: string; pageIndex: number } | null;
}
