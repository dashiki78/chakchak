/**
 * 직접 제작한 예시 PDF 생성기 (개발 시드·테스트 전용). 실제 교재 원본을 저장소에 넣지 않는다.
 * 외부 의존성 없이 Helvetica(base-14)로 영문·숫자 수학 문제와 도형을 그린다. 한글은 base-14 폰트에 없어 쓰지 않는다.
 */
export interface SamplePage {
  heading: string;
  problems: string[];
}

const PAGE_W = 595;
const PAGE_H = 842;

function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function pageContent(page: SamplePage, pageNo: number): string {
  const parts: string[] = [];
  parts.push(`BT /F1 18 Tf 56 ${PAGE_H - 70} Td (${esc(page.heading)}) Tj ET`);
  parts.push(`0.6 w 56 ${PAGE_H - 82} m ${PAGE_W - 56} ${PAGE_H - 82} l S`);
  let y = PAGE_H - 130;
  page.problems.forEach((text, i) => {
    parts.push(`BT /F1 13 Tf 64 ${y} Td (${i + 1}. ${esc(text)}) Tj ET`);
    // 문제 아래 풀이 칸 테두리
    parts.push(`0.4 w 64 ${y - 90} ${PAGE_W - 128} 76 re S`);
    y -= 120;
  });
  parts.push(`BT /F1 9 Tf ${PAGE_W / 2 - 10} 36 Td (- ${pageNo} -) Tj ET`);
  return parts.join('\n');
}

export function buildSamplePdf(pages: SamplePage[]): Buffer {
  const objects: string[] = [];
  const add = (s: string) => {
    objects.push(s);
    return objects.length; // 1-based object number
  };
  const catalogNo = add(''); // placeholder
  const pagesNo = add('');
  const fontNo = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageNos: number[] = [];
  pages.forEach((p, i) => {
    const content = pageContent(p, i + 1);
    const contentNo = add(
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    );
    const pageNo = add(
      `<< /Type /Page /Parent ${pagesNo} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Contents ${contentNo} 0 R /Resources << /Font << /F1 ${fontNo} 0 R >> >> >>`,
    );
    pageNos.push(pageNo);
  });
  objects[catalogNo - 1] = `<< /Type /Catalog /Pages ${pagesNo} 0 R >>`;
  objects[pagesNo - 1] =
    `<< /Type /Pages /Kids [${pageNos.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageNos.length} >>`;

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogNo} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 시드용 3페이지 예시 교재 */
export const SAMPLE_TEXTBOOK_PAGES: SamplePage[] = [
  {
    heading: 'Chapter 1. Linear Equations',
    problems: [
      'Solve for x:  3x + 5 = 20',
      'Solve for x:  2(x - 4) = x + 6',
      'Find x if  (x / 3) - 2 = 5',
      'If 5x - 7 = 3x + 9, find the value of 2x.',
      'Solve:  4 - (x + 1) = 2x - 6',
    ],
  },
  {
    heading: 'Chapter 2. Ratios and Percent',
    problems: [
      'A shirt costs 24,000 won after a 20% discount. Find the original price.',
      'Simplify the ratio 36 : 54.',
      'What is 15% of 260?',
      '12 is 30% of what number?',
      'The ratio of boys to girls is 3:4. There are 28 students. How many girls?',
    ],
  },
  {
    heading: 'Chapter 3. Geometry Basics',
    problems: [
      'A rectangle has width 7 cm and perimeter 30 cm. Find its area.',
      'Two angles of a triangle are 48 and 71 degrees. Find the third angle.',
      'Find the area of a triangle with base 12 and height 9.',
      'A square has area 144 square cm. Find its perimeter.',
      'A circle has radius 5. Find its circumference using pi = 3.14.',
    ],
  },
];
