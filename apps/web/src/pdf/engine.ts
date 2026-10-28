import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { NormalizedRect, Rotation } from '@chakchak/contracts';
import { rotatedSize } from '@chakchak/ink';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export type { PDFDocumentProxy };

export class PdfOpenError extends Error {
  constructor(
    readonly reason: 'PASSWORD' | 'INVALID' | 'NETWORK' | 'UNKNOWN',
    message: string,
  ) {
    super(message);
    this.name = 'PdfOpenError';
  }
}

function classify(e: unknown): PdfOpenError {
  const name = (e as { name?: string }).name ?? '';
  if (name === 'PasswordException')
    return new PdfOpenError(
      'PASSWORD',
      '암호로 보호된 PDF는 등록할 수 없습니다. 암호를 해제한 파일을 올려 주세요.',
    );
  if (name === 'InvalidPDFException')
    return new PdfOpenError('INVALID', '손상되었거나 PDF 형식이 아닌 파일입니다.');
  if (name === 'MissingPDFException' || name === 'UnexpectedResponseException')
    return new PdfOpenError('NETWORK', 'PDF 파일을 내려받지 못했습니다. 네트워크를 확인해 주세요.');
  return new PdfOpenError('UNKNOWN', 'PDF를 열지 못했습니다.');
}

const COMMON = {
  cMapUrl: '/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/pdfjs/standard_fonts/',
  isEvalSupported: false,
};

/** 로컬 파일(업로드 전 검사)로 연다. 암호·손상은 PdfOpenError로 구분한다. */
export async function openPdfFromFile(file: File): Promise<PDFDocumentProxy> {
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    return await pdfjs.getDocument({ data, ...COMMON }).promise;
  } catch (e) {
    throw classify(e);
  }
}

/** 워커 작업·네트워크 요청을 끊고 메모리를 해제한다. */
export function closePdf(doc: PDFDocumentProxy | null | undefined): Promise<void> {
  return doc ? doc.loadingTask.destroy().catch(() => undefined) : Promise.resolve();
}

/** presigned URL로 연다. 자격증명 쿠키는 보내지 않는다. */
export async function openPdfFromUrl(url: string): Promise<PDFDocumentProxy> {
  try {
    return await pdfjs.getDocument({ url, withCredentials: false, ...COMMON }).promise;
  } catch (e) {
    throw classify(e);
  }
}

export interface RenderedPage {
  canvas: HTMLCanvasElement;
  /** 회전 전 페이지 크기(pt) */
  pagePt: { width: number; height: number };
  /** 회전 후 페이지 크기(pt) */
  rotatedPt: { width: number; height: number };
  scale: number;
  rotation: Rotation;
  pageIndex: number;
}

/**
 * 페이지 하나를 주어진 배율·회전으로 렌더한다. rotation은 사용자 회전(페이지 고유 /Rotate 위에 더한다).
 * 결과 캔버스 크기 = 회전 후 pt × scale.
 */
export async function renderPage(
  doc: PDFDocumentProxy,
  pageIndex: number,
  scale: number,
  rotation: Rotation,
  signal?: { cancelled: boolean },
): Promise<RenderedPage> {
  const page: PDFPageProxy = await doc.getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale, rotation: page.rotate + rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const task = page.render({ canvasContext: ctx, viewport, canvas });
  if (signal) {
    const check = setInterval(() => {
      if (signal.cancelled) task.cancel();
    }, 50);
    try {
      await task.promise;
    } finally {
      clearInterval(check);
    }
  } else {
    await task.promise;
  }
  const pagePt = { width: base.width, height: base.height };
  return {
    canvas,
    pagePt,
    rotatedPt: rotatedSize(pagePt, rotation),
    scale,
    rotation,
    pageIndex,
  };
}

/**
 * 선택 영역만 고해상도로 렌더해 PNG Blob으로 만든다 (클라이언트 크롭, docs/10 §6.1).
 * 미리보기 배율과 무관하게 페이지 pt 좌표에서 다시 렌더하므로 PDF-03을 만족한다.
 */
export async function renderCrop(
  doc: PDFDocumentProxy,
  pageIndex: number,
  rotation: Rotation,
  rect: NormalizedRect,
  targetWidthPx = 1400,
): Promise<{ blob: Blob; width: number; height: number }> {
  const page = await doc.getPage(pageIndex + 1);
  const base = page.getViewport({ scale: 1, rotation: page.rotate + rotation });
  const cropWpt = rect.width * base.width;
  const cropHpt = rect.height * base.height;
  const scale = Math.min(6, Math.max(1.5, targetWidthPx / cropWpt));
  const width = Math.max(1, Math.round(cropWpt * scale));
  const height = Math.max(1, Math.round(cropHpt * scale));
  const viewport = page.getViewport({
    scale,
    rotation: page.rotate + rotation,
    offsetX: -rect.x * base.width * scale,
    offsetY: -rect.y * base.height * scale,
  });
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('이미지 생성 실패'))), 'image/png'),
  );
  return { blob, width, height };
}

/** 페이지 캔버스 LRU 캐시. 긴 PDF에서 메모리 폭주를 막는다(10 §8). */
export class PageCache {
  private map = new Map<string, RenderedPage>();
  constructor(private readonly max = 6) {}
  key(pageIndex: number, scale: number, rotation: number) {
    return `${pageIndex}:${scale.toFixed(3)}:${rotation}`;
  }
  get(k: string): RenderedPage | undefined {
    const v = this.map.get(k);
    if (v) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: string, v: RenderedPage) {
    this.map.set(k, v);
    while (this.map.size > this.max) {
      const first = this.map.keys().next().value as string;
      const old = this.map.get(first);
      this.map.delete(first);
      if (old) {
        old.canvas.width = 0;
        old.canvas.height = 0;
      }
    }
  }
  clear() {
    for (const v of this.map.values()) {
      v.canvas.width = 0;
      v.canvas.height = 0;
    }
    this.map.clear();
  }
}
