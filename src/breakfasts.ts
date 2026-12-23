export type BreakfastFormat = 'video' | 'text' | 'both';

export type BreakfastItem = {
  id: string;
  title: string;
  date: string;
  formattedDate: string;
  duration: string;
  readTime: string;
  format: BreakfastFormat;
  scriptureRef: string;
  scriptureText: string;
  dailyVerseRef?: string;
  dailyVerse?: {
    id?: number;
    bookId: string;
    chapter: number;
    number: number;
    text: string;
    bookName: string;
    bookAbbr?: string;
    testament?: 'AT' | 'NT';
    version?: string;
    versionName?: string;
  };
  dailyVerseRefEn?: string;
  dailyVerseEn?: {
    id?: number;
    bookId: string;
    chapter: number;
    number: number;
    text: string;
    bookName: string;
    bookAbbr?: string;
    testament?: 'AT' | 'NT';
    version?: string;
    versionName?: string;
  };
  author: string;
  tags: string[];
  summary: string;
  text: string;
  prayer: string;
  videoDurationSeconds: number;
  publishedOn?: string;
  publishTime?: string;
  updatedAt?: string;
  thumbnailUrl?: string;
  coverUrl?: string;
  videoUrl?: string;
  audioUrl?: string;
  pdfUrl?: string;
};

/**
 * Génère un document PDF binaire standard (PDF 1.4) sans dépendance tierce lourde.
 */
export function generateBreakfastPdfBuffer(item: BreakfastItem): Buffer {
  const clean = (str: string) =>
    str
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Supprime les diacritiques pour la police Type1 standard
      .replace(/[()\\]/g, '\\$&')
      .replace(/[\r\n]+/g, ' ');

  const title = clean(item.title);
  const date = clean(item.formattedDate);
  const author = clean(item.author);
  const scriptureRef = clean(item.scriptureRef);
  const scripture = clean(item.scriptureText);
  const summary = clean(item.summary);
  const prayer = clean(item.prayer);

  const paragraphs = item.text
    .split('\n\n')
    .map(p => clean(p.trim()))
    .filter(Boolean);

  let stream = `BT
/F1 18 Tf
50 780 Td
(${title}) Tj
/F2 11 Tf
0 -24 Td
(${date} - Par ${author}) Tj
0 -26 Td
/F1 12 Tf
(Passage biblique : ${scriptureRef}) Tj
0 -18 Td
/F3 10 Tf
(${scripture.slice(0, 85)}) Tj
`;

  if (scripture.length > 85) {
    stream += `0 -14 Td
(${scripture.slice(85, 170)}) Tj
`;
  }

  stream += `0 -28 Td
/F1 13 Tf
(Points cles :) Tj
0 -18 Td
/F2 10 Tf
(${summary.slice(0, 90)}) Tj
`;

  if (summary.length > 90) {
    stream += `0 -14 Td
(${summary.slice(90, 180)}) Tj
`;
  }

  stream += `0 -28 Td
/F1 13 Tf
(Meditation :) Tj
`;

  for (const para of paragraphs) {
    stream += `0 -18 Td
/F2 10 Tf
(${para.slice(0, 90)}) Tj
`;
    if (para.length > 90) {
      stream += `0 -14 Td
(${para.slice(90, 180)}) Tj
`;
    }
  }

  stream += `0 -28 Td
/F1 13 Tf
(Priere du jour :) Tj
0 -18 Td
/F3 10 Tf
(${prayer.slice(0, 90)}) Tj
`;

  if (prayer.length > 90) {
    stream += `0 -14 Td
(${prayer.slice(90, 180)}) Tj
`;
  }

  stream += `0 -36 Td
/F2 9 Tf
(Koinonia - Meditation quotidienne du matin - https://koinonia.app) Tj
ET`;

  const streamBuf = Buffer.from(stream, 'utf8');
  const streamLength = streamBuf.length;

  const header = `%PDF-1.4\n`;
  const obj1 = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  const obj2 = `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`;
  const obj3 = `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>\nendobj\n`;
  const obj4 = `4 0 obj\n<< /Length ${streamLength} >>\nstream\n${stream}\nendstream\nendobj\n`;
  const obj5 = `5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n`;
  const obj6 = `6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`;
  const obj7 = `7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique >>\nendobj\n`;

  let offset = Buffer.byteLength(header, 'utf8');
  const off1 = offset; offset += Buffer.byteLength(obj1, 'utf8');
  const off2 = offset; offset += Buffer.byteLength(obj2, 'utf8');
  const off3 = offset; offset += Buffer.byteLength(obj3, 'utf8');
  const off4 = offset; offset += Buffer.byteLength(obj4, 'utf8');
  const off5 = offset; offset += Buffer.byteLength(obj5, 'utf8');
  const off6 = offset; offset += Buffer.byteLength(obj6, 'utf8');
  const off7 = offset; offset += Buffer.byteLength(obj7, 'utf8');

  const xref = `xref\n0 8\n0000000000 65535 f \n${String(off1).padStart(10, '0')} 00000 n \n${String(off2).padStart(10, '0')} 00000 n \n${String(off3).padStart(10, '0')} 00000 n \n${String(off4).padStart(10, '0')} 00000 n \n${String(off5).padStart(10, '0')} 00000 n \n${String(off6).padStart(10, '0')} 00000 n \n${String(off7).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;

  return Buffer.from(header + obj1 + obj2 + obj3 + obj4 + obj5 + obj6 + obj7 + xref + trailer, 'utf8');
}
