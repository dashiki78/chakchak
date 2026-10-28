import { z } from 'zod';
import type { AssetStatus } from './assets.js';

export const CreateTextbookRequest = z.object({
  title: z.string().trim().min(1).max(120),
  grade: z.string().trim().max(40).optional(),
  subject: z.string().trim().max(40).optional(),
  editionLabel: z.string().trim().max(60).optional(),
  pdfAssetId: z.uuid(),
  pageCount: z.number().int().positive().max(5000),
});
export type CreateTextbookRequest = z.infer<typeof CreateTextbookRequest>;

export const AddTextbookVersionRequest = z.object({
  pdfAssetId: z.uuid(),
  pageCount: z.number().int().positive().max(5000),
});
export type AddTextbookVersionRequest = z.infer<typeof AddTextbookVersionRequest>;

export interface TextbookVersionDto {
  id: string;
  version: number;
  pageCount: number | null;
  pdfAssetId: string;
  pdfAssetStatus: AssetStatus;
  cropCount: number;
  createdAt: string;
}

export interface TextbookDto {
  id: string;
  title: string;
  grade: string | null;
  subject: string | null;
  editionLabel: string | null;
  createdAt: string;
  versions: TextbookVersionDto[];
}
