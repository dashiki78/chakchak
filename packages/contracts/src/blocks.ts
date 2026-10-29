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

// ---------------------------------------------------------------------------
// 개념 설명·동영상 블록 설정 (block_versions.config). 02 §3.
// ---------------------------------------------------------------------------

export const ConceptConfig = z.object({
  /** 강사용 설명 메모 (학생에게 보이지 않음) */
  teacherNotes: z.string().trim().max(2000).default(''),
  /** 학생 화면에 보여 줄 안내 (선택) */
  studentNotes: z.string().trim().max(1000).default(''),
});
export type ConceptConfig = z.infer<typeof ConceptConfig>;

export const VideoSource = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ASSET'), assetId: z.uuid() }),
  z.object({
    type: z.literal('YOUTUBE'),
    videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/, 'YouTube 영상 ID 형식이 아닙니다.'),
  }),
]);
export type VideoSource = z.infer<typeof VideoSource>;

export const VideoConfig = z
  .object({
    source: VideoSource.nullable().default(null),
    /** 재생 시작 지점(초) */
    startSec: z.number().int().nonnegative().max(86_400).default(0),
    /** 재생 끝 지점(초). null이면 영상 끝까지 */
    endSec: z.number().int().positive().max(86_400).nullable().default(null),
    studentNotes: z.string().trim().max(1000).default(''),
  })
  .refine((v) => v.endSec === null || v.endSec > v.startSec, {
    message: '끝 지점은 시작 지점보다 커야 합니다.',
    path: ['endSec'],
  });
export type VideoConfig = z.infer<typeof VideoConfig>;

/** 개념 설명·동영상 블록 초안 만들기. 한 문제 블록은 /blocks/crops, 독립 세트는 M3-3. */
export const CreateBlockRequest = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('CONCEPT'),
    title: z.string().trim().min(1).max(120),
    config: ConceptConfig.default({ teacherNotes: '', studentNotes: '' }),
  }),
  z.object({
    kind: z.literal('VIDEO'),
    title: z.string().trim().min(1).max(120),
    config: VideoConfig.default({ source: null, startSec: 0, endSec: null, studentNotes: '' }),
  }),
  z.object({
    kind: z.literal('INDEPENDENT_SET'),
    title: z.string().trim().min(1).max(120),
  }),
]);

// ---------------------------------------------------------------------------
// 독립 문제 세트의 단위 (02 §5: 페이지 / 한 문제 / 강사 지정 묶음). 정답은 단위마다 따로.
// ---------------------------------------------------------------------------

export const AddSetUnitRequest = z.discriminatedUnion('unitKind', [
  /** 교재 페이지 전체를 한 단위로. 클라이언트가 페이지를 렌더해 올린 이미지를 배경으로 쓴다 */
  z.object({
    unitKind: z.literal('PAGE'),
    textbookVersionId: z.uuid(),
    pageIndex: z.number().int().nonnegative(),
    rotation: Rotation,
    imageAssetId: z.uuid(),
    imageWidth: z.number().int().positive().max(8000),
    imageHeight: z.number().int().positive().max(8000),
    label: z.string().trim().min(1).max(60).optional(),
    printedPageLabel: z.string().trim().max(20).optional(),
  }),
  /** 기존 크롭 문항 여러 개를 한 필기 공간에 묶는다. 하나면 PROBLEM 단위 */
  z.object({
    unitKind: z.literal('GROUP'),
    label: z.string().trim().min(1).max(60),
    problemSourceIds: z.array(z.uuid()).min(1).max(12),
    imageAssetId: z.uuid(),
    imageWidth: z.number().int().positive().max(8000),
    imageHeight: z.number().int().positive().max(12000),
  }),
]);
export type AddSetUnitRequest = z.infer<typeof AddSetUnitRequest>;

export const UpdateSetUnitRequest = z.object({
  label: z.string().trim().min(1).max(60),
});
export type UpdateSetUnitRequest = z.infer<typeof UpdateSetUnitRequest>;

export const ReorderSetUnitsRequest = z.object({
  unitIds: z.array(z.uuid()).min(1).max(100),
  expectedRevision: z.number().int().nonnegative(),
});
export type ReorderSetUnitsRequest = z.infer<typeof ReorderSetUnitsRequest>;

export const ProblemSourceListQuery = z.object({
  textbookId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
});
export type ProblemSourceListQuery = z.infer<typeof ProblemSourceListQuery>;

/** 묶음 단위를 만들 때 고르는 크롭 문항 */
export interface ProblemSourceListItemDto {
  id: string;
  stableProblemId: string;
  textbookId: string;
  textbookTitle: string;
  pageIndex: number;
  rotation: Rotation;
  cropAssetId: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  /** 이 문항을 쓰는 블록 제목 (첫 번째) */
  blockTitle: string | null;
  createdAt: string;
}
export type CreateBlockRequest = z.infer<typeof CreateBlockRequest>;

export const UpdateDraftRequest = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  /** 개념·동영상 블록의 설정. 종류에 맞는 스키마로 서버가 검사한다 */
  config: z.record(z.string(), z.unknown()).optional(),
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

export interface UnitProblemRefDto {
  problemSourceId: string;
  stableProblemId: string;
  textbookTitle: string | null;
  pageIndex: number | null;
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
  /** 단위가 포함한 원본 문항 (페이지 단위는 페이지 전체를 가리키는 원본 하나) */
  problems: UnitProblemRefDto[];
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
  /** 종류별 설정. CONCEPT→ConceptConfig, VIDEO→VideoConfig, SINGLE_PROBLEM→{viewportConvention} */
  config: Record<string, unknown>;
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
