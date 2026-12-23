import { DatabaseSync } from 'node:sqlite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = resolve(__dirname, '../data/bible.db');

export type BibleVersionId = 'lsg' | 'nkjv';

export const BIBLE_VERSION_NAMES: Record<BibleVersionId, string> = {
  lsg: 'Louis Segond 1910',
  nkjv: 'New King James Version',
};

export type BibleBookRow = {
  id: string;
  code: string;
  name: string;
  abbr: string;
  name_en?: string;
  abbr_en?: string;
  testament: 'AT' | 'NT';
  chapters_count: number;
  book_order: number;
};

export type BibleVerseRow = {
  id: number;
  book_id: string;
  chapter: number;
  number: number;
  text: string;
};

export type BibleSearchHit = BibleVerseRow & {
  book_name: string;
  book_abbr: string;
  testament: 'AT' | 'NT';
};

let dbInstance: DatabaseSync | null = null;

function ensureDailyVersesTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_verses (
      date TEXT PRIMARY KEY,
      verse_id INTEGER NOT NULL,
      book_id TEXT NOT NULL,
      chapter INTEGER NOT NULL,
      number INTEGER NOT NULL,
      text TEXT NOT NULL,
      book_name TEXT NOT NULL,
      book_abbr TEXT NOT NULL,
      testament TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (verse_id) REFERENCES bible_verses(id)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_verses_date ON daily_verses(date);
  `);
}

export function getBibleDb(): DatabaseSync {
  if (!dbInstance) {
    if (!existsSync(DB_PATH)) {
      throw new Error(`La base de données biblique est introuvable à ${DB_PATH}. Exécutez npm run db:bible.`);
    }
    dbInstance = new DatabaseSync(DB_PATH);
    ensureDailyVersesTable(dbInstance);
  }
  return dbInstance;
}

export function normalizeSearchQuery(query: string): string {
  return query
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .trim();
}

function localizeBookRow(row: BibleBookRow, version: BibleVersionId): BibleBookRow {
  if (version === 'nkjv' && row.name_en) {
    return {
      ...row,
      name: row.name_en,
      abbr: row.abbr_en || row.abbr,
    };
  }
  return row;
}

/** Récupère la liste ordonnée des 66 livres bibliques */
export function getBibleBooks(version: BibleVersionId = 'lsg'): BibleBookRow[] {
  const db = getBibleDb();
  const rows = db.prepare('SELECT * FROM bible_books ORDER BY book_order ASC').all() as unknown as BibleBookRow[];
  return rows.map(row => localizeBookRow(row, version));
}

/** Récupère un livre par son identifiant */
export function getBibleBook(bookId: string, version: BibleVersionId = 'lsg'): BibleBookRow | undefined {
  const db = getBibleDb();
  const row = db.prepare('SELECT * FROM bible_books WHERE id = ?').get(bookId) as unknown as BibleBookRow | undefined;
  return row ? localizeBookRow(row, version) : undefined;
}

/** Récupère tous les versets d'un chapitre donné */
export function getBibleChapter(
  bookId: string,
  chapter: number,
  version: BibleVersionId = 'lsg',
): {
  book: BibleBookRow;
  chapter: number;
  version: BibleVersionId;
  versionName: string;
  verses: { number: number; text: string }[];
  previous?: { bookId: string; chapter: number };
  next?: { bookId: string; chapter: number };
} | null {
  const db = getBibleDb();
  const book = getBibleBook(bookId, version);
  if (!book || chapter < 1 || chapter > book.chapters_count) {
    return null;
  }

  const table = version === 'nkjv' ? 'bible_verses_en' : 'bible_verses';
  const rows = db.prepare(
    `SELECT number, text FROM ${table} WHERE book_id = ? AND chapter = ? ORDER BY number ASC`,
  ).all(bookId, chapter) as unknown as { number: number; text: string }[];

  const allBooks = getBibleBooks(version);
  const currentIndex = allBooks.findIndex(b => b.id === bookId);

  let previous: { bookId: string; chapter: number } | undefined;
  if (chapter > 1) {
    previous = { bookId, chapter: chapter - 1 };
  } else if (currentIndex > 0) {
    const prevBook = allBooks[currentIndex - 1];
    previous = { bookId: prevBook.id, chapter: prevBook.chapters_count };
  }

  let next: { bookId: string; chapter: number } | undefined;
  if (chapter < book.chapters_count) {
    next = { bookId, chapter: chapter + 1 };
  } else if (currentIndex < allBooks.length - 1) {
    const nextBook = allBooks[currentIndex + 1];
    next = { bookId: nextBook.id, chapter: 1 };
  }

  return {
    book,
    chapter,
    version,
    versionName: BIBLE_VERSION_NAMES[version],
    verses: rows,
    previous,
    next,
  };
}

/** Recherche plein texte dans les versets de la Bible */
export function searchBible(
  query: string,
  options: { testament?: 'AT' | 'NT'; bookId?: string; limit?: number; offset?: number; version?: BibleVersionId } = {},
): {
  total: number;
  limit: number;
  offset: number;
  version: BibleVersionId;
  hits: BibleSearchHit[];
} {
  const version = options.version ?? 'lsg';
  const db = getBibleDb();
  const normalized = normalizeSearchQuery(query);
  if (!normalized || normalized.length < 2) {
    return { total: 0, limit: options.limit ?? 20, offset: options.offset ?? 0, version, hits: [] };
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);

  const words = normalized.split(/\s+/).filter(Boolean);
  const likeConditions: string[] = [];
  const params: (string | number | null)[] = [];

  for (const word of words) {
    likeConditions.push('v.text_normalized LIKE ?');
    params.push(`%${word}%`);
  }

  let filterClause = '';
  if (options.testament) {
    filterClause += ' AND b.testament = ?';
    params.push(options.testament);
  }
  if (options.bookId) {
    filterClause += ' AND v.book_id = ?';
    params.push(options.bookId);
  }

  const table = version === 'nkjv' ? 'bible_verses_en' : 'bible_verses';
  const nameExpr = version === 'nkjv' ? "COALESCE(NULLIF(b.name_en, ''), b.name)" : 'b.name';
  const abbrExpr = version === 'nkjv' ? "COALESCE(NULLIF(b.abbr_en, ''), b.abbr)" : 'b.abbr';
  const whereSql = `WHERE ${likeConditions.join(' AND ')} ${filterClause}`;

  const countRow = db.prepare(
    `SELECT COUNT(*) as total FROM ${table} v JOIN bible_books b ON b.id = v.book_id ${whereSql}`,
  ).get(...params) as { total: number } | undefined;

  const total = countRow?.total ?? 0;

  const queryParams = [...params, limit, offset];
  const hits = db.prepare(`
    SELECT v.id, v.book_id, v.chapter, v.number, v.text, ${nameExpr} as book_name, ${abbrExpr} as book_abbr, b.testament
    FROM ${table} v
    JOIN bible_books b ON b.id = v.book_id
    ${whereSql}
    ORDER BY b.book_order ASC, v.chapter ASC, v.number ASC
    LIMIT ? OFFSET ?
  `).all(...queryParams) as unknown as BibleSearchHit[];

  return {
    total,
    limit,
    offset,
    version,
    hits,
  };
}

export type DailyVerseRecord = BibleSearchHit & {
  date: string;
  bookId: string;
  bookName: string;
  bookAbbr: string;
  version?: BibleVersionId;
  versionName?: string;
};

/**
 * Récupère ou génère le verset du jour (LSG 1910 par défaut, ou NKJV si version === 'nkjv').
 */
export function getDailyVerse(
  dateStr?: string,
  force = false,
  version: BibleVersionId = 'lsg',
): DailyVerseRecord {
  const db = getBibleDb();
  const dateKey = dateStr || new Date().toISOString().slice(0, 10);

  let lsgRow: (DailyVerseRecord & { verse_id?: number }) | undefined;
  if (!force) {
    lsgRow = db.prepare(`
      SELECT date, verse_id as id, book_id, chapter, number, text, book_name, book_abbr, testament
      FROM daily_verses
      WHERE date = ?
    `).get(dateKey) as unknown as (DailyVerseRecord & { verse_id?: number }) | undefined;
  }

  if (!lsgRow) {
    const candidate = db.prepare(`
      SELECT v.id, v.book_id, v.chapter, v.number, v.text, b.name as book_name, b.abbr as book_abbr, b.testament
      FROM bible_verses v
      JOIN bible_books b ON b.id = v.book_id
      WHERE b.id IN (
        'psaumes', 'proverbes', 'esaie', 'jeremie', 'lamentations', 'habacuc', 'sophonie',
        'matthieu', 'marc', 'luc', 'jean', 'actes', 'romains', '1corinthiens', '2corinthiens',
        'galates', 'ephesiens', 'philippiens', 'colossiens', '1thessaloniciens', '1timothee',
        '2timothee', 'hebreux', 'jacques', '1pierre', '1jean', 'apocalypse'
      )
        AND LENGTH(v.text) >= 40 AND LENGTH(v.text) <= 260
        AND v.text_normalized NOT LIKE '%engendra%'
        AND v.text_normalized NOT LIKE '%voici la posterite%'
      ORDER BY RANDOM()
      LIMIT 1
    `).get() as unknown as BibleSearchHit | undefined;

    const selected = candidate || (db.prepare(`
      SELECT v.id, v.book_id, v.chapter, v.number, v.text, b.name as book_name, b.abbr as book_abbr, b.testament
      FROM bible_verses v
      JOIN bible_books b ON b.id = v.book_id
      WHERE v.book_id = 'jean' AND v.chapter = 15 AND v.number = 4
    `).get() as unknown as BibleSearchHit);

    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO daily_verses (date, verse_id, book_id, chapter, number, text, book_name, book_abbr, testament, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        verse_id = excluded.verse_id,
        book_id = excluded.book_id,
        chapter = excluded.chapter,
        number = excluded.number,
        text = excluded.text,
        book_name = excluded.book_name,
        book_abbr = excluded.book_abbr,
        testament = excluded.testament,
        created_at = excluded.created_at
    `).run(
      dateKey,
      selected.id,
      selected.book_id,
      selected.chapter,
      selected.number,
      selected.text,
      selected.book_name,
      selected.book_abbr,
      selected.testament,
      createdAt,
    );

    lsgRow = {
      ...selected,
      date: dateKey,
      bookId: selected.book_id,
      bookName: selected.book_name,
      bookAbbr: selected.book_abbr,
    };
  }

  const normalizedLsg: DailyVerseRecord = {
    ...lsgRow,
    id: lsgRow.id ?? lsgRow.verse_id ?? 0,
    date: dateKey,
    bookId: lsgRow.book_id,
    bookName: lsgRow.book_name,
    bookAbbr: lsgRow.book_abbr,
    version: 'lsg',
    versionName: BIBLE_VERSION_NAMES.lsg,
  };

  if (version !== 'nkjv') {
    return normalizedLsg;
  }

  const nkjvMatch = db.prepare(`
    SELECT v.id, v.book_id, v.chapter, v.number, v.text,
           COALESCE(NULLIF(b.name_en, ''), b.name) as book_name,
           COALESCE(NULLIF(b.abbr_en, ''), b.abbr) as book_abbr,
           b.testament
    FROM bible_verses_en v
    JOIN bible_books b ON b.id = v.book_id
    WHERE v.book_id = ? AND v.chapter = ? AND v.number = ?
  `).get(normalizedLsg.book_id, normalizedLsg.chapter, normalizedLsg.number) as unknown as BibleSearchHit | undefined;

  const fallbackNkjv = nkjvMatch || (db.prepare(`
    SELECT v.id, v.book_id, v.chapter, v.number, v.text,
           COALESCE(NULLIF(b.name_en, ''), b.name) as book_name,
           COALESCE(NULLIF(b.abbr_en, ''), b.abbr) as book_abbr,
           b.testament
    FROM bible_verses_en v
    JOIN bible_books b ON b.id = v.book_id
    WHERE v.book_id = 'jean' AND v.chapter = 15 AND v.number = 4
  `).get() as unknown as BibleSearchHit | undefined);

  if (!fallbackNkjv) {
    return normalizedLsg;
  }

  return {
    ...fallbackNkjv,
    date: dateKey,
    bookId: fallbackNkjv.book_id,
    bookName: fallbackNkjv.book_name,
    bookAbbr: fallbackNkjv.book_abbr,
    version: 'nkjv',
    versionName: BIBLE_VERSION_NAMES.nkjv,
  };
}
