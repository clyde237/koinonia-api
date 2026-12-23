import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');
const SOURCE_TXT = resolve(ROOT_DIR, 'fraLSG_vpl/fraLSG_vpl.txt');
const NKJV_ASSET_JSON = resolve(__dirname, '../assets/en_nkjv.json');
const NKJV_ROOT_JSON = resolve(ROOT_DIR, 'en_nkjv.json');
const TARGET_DB = resolve(__dirname, '../data/bible.db');

export const BIBLE_BOOKS = [
  // Ancien Testament / Old Testament (39 books)
  { id: 'genese', code: 'GEN', name: 'Genèse', abbr: 'Gn', nameEn: 'Genesis', abbrEn: 'Gen', testament: 'AT', chaptersCount: 50 },
  { id: 'exode', code: 'EXO', name: 'Exode', abbr: 'Ex', nameEn: 'Exodus', abbrEn: 'Exod', testament: 'AT', chaptersCount: 40 },
  { id: 'levitique', code: 'LEV', name: 'Lévitique', abbr: 'Lv', nameEn: 'Leviticus', abbrEn: 'Lev', testament: 'AT', chaptersCount: 27 },
  { id: 'nombres', code: 'NUM', name: 'Nombres', abbr: 'Nb', nameEn: 'Numbers', abbrEn: 'Num', testament: 'AT', chaptersCount: 36 },
  { id: 'deuteronome', code: 'DEU', name: 'Deutéronome', abbr: 'Dt', nameEn: 'Deuteronomy', abbrEn: 'Deut', testament: 'AT', chaptersCount: 34 },
  { id: 'josue', code: 'JOS', name: 'Josué', abbr: 'Jos', nameEn: 'Joshua', abbrEn: 'Josh', testament: 'AT', chaptersCount: 24 },
  { id: 'juges', code: 'JDG', name: 'Juges', abbr: 'Jg', nameEn: 'Judges', abbrEn: 'Judg', testament: 'AT', chaptersCount: 21 },
  { id: 'ruth', code: 'RUT', name: 'Ruth', abbr: 'Rt', nameEn: 'Ruth', abbrEn: 'Ruth', testament: 'AT', chaptersCount: 4 },
  { id: '1samuel', code: '1SA', name: '1 Samuel', abbr: '1S', nameEn: '1 Samuel', abbrEn: '1 Sam', testament: 'AT', chaptersCount: 31 },
  { id: '2samuel', code: '2SA', name: '2 Samuel', abbr: '2S', nameEn: '2 Samuel', abbrEn: '2 Sam', testament: 'AT', chaptersCount: 24 },
  { id: '1rois', code: '1KI', name: '1 Rois', abbr: '1R', nameEn: '1 Kings', abbrEn: '1 Kgs', testament: 'AT', chaptersCount: 22 },
  { id: '2rois', code: '2KI', name: '2 Rois', abbr: '2R', nameEn: '2 Kings', abbrEn: '2 Kgs', testament: 'AT', chaptersCount: 25 },
  { id: '1chroniques', code: '1CH', name: '1 Chroniques', abbr: '1Ch', nameEn: '1 Chronicles', abbrEn: '1 Chr', testament: 'AT', chaptersCount: 29 },
  { id: '2chroniques', code: '2CH', name: '2 Chroniques', abbr: '2Ch', nameEn: '2 Chronicles', abbrEn: '2 Chr', testament: 'AT', chaptersCount: 36 },
  { id: 'esdras', code: 'EZR', name: 'Esdras', abbr: 'Esd', nameEn: 'Ezra', abbrEn: 'Ezra', testament: 'AT', chaptersCount: 10 },
  { id: 'nehemie', code: 'NEH', name: 'Néhémie', abbr: 'Né', nameEn: 'Nehemiah', abbrEn: 'Neh', testament: 'AT', chaptersCount: 13 },
  { id: 'esther', code: 'EST', name: 'Esther', abbr: 'Est', nameEn: 'Esther', abbrEn: 'Esth', testament: 'AT', chaptersCount: 10 },
  { id: 'job', code: 'JOB', name: 'Job', abbr: 'Jb', nameEn: 'Job', abbrEn: 'Job', testament: 'AT', chaptersCount: 42 },
  { id: 'psaumes', code: 'PSA', name: 'Psaumes', abbr: 'Ps', nameEn: 'Psalms', abbrEn: 'Ps', testament: 'AT', chaptersCount: 150 },
  { id: 'proverbes', code: 'PRO', name: 'Proverbes', abbr: 'Pr', nameEn: 'Proverbs', abbrEn: 'Prov', testament: 'AT', chaptersCount: 31 },
  { id: 'ecclesiaste', code: 'ECC', name: 'Ecclésiaste', abbr: 'Ec', nameEn: 'Ecclesiastes', abbrEn: 'Eccl', testament: 'AT', chaptersCount: 12 },
  { id: 'cantique', code: 'SOL', name: 'Cantique des Cantiques', abbr: 'Ct', nameEn: 'Song of Solomon', abbrEn: 'Song', testament: 'AT', chaptersCount: 8 },
  { id: 'esaie', code: 'ISA', name: 'Ésaïe', abbr: 'És', nameEn: 'Isaiah', abbrEn: 'Isa', testament: 'AT', chaptersCount: 66 },
  { id: 'jeremie', code: 'JER', name: 'Jérémie', abbr: 'Jér', nameEn: 'Jeremiah', abbrEn: 'Jer', testament: 'AT', chaptersCount: 52 },
  { id: 'lamentations', code: 'LAM', name: 'Lamentations', abbr: 'Lm', nameEn: 'Lamentations', abbrEn: 'Lam', testament: 'AT', chaptersCount: 5 },
  { id: 'ezechiel', code: 'EZE', name: 'Ézéchiel', abbr: 'Éz', nameEn: 'Ezekiel', abbrEn: 'Ezek', testament: 'AT', chaptersCount: 48 },
  { id: 'daniel', code: 'DAN', name: 'Daniel', abbr: 'Da', nameEn: 'Daniel', abbrEn: 'Dan', testament: 'AT', chaptersCount: 12 },
  { id: 'osee', code: 'HOS', name: 'Osée', abbr: 'Os', nameEn: 'Hosea', abbrEn: 'Hos', testament: 'AT', chaptersCount: 14 },
  { id: 'joel', code: 'JOE', name: 'Joël', abbr: 'Jl', nameEn: 'Joel', abbrEn: 'Joel', testament: 'AT', chaptersCount: 3 },
  { id: 'amos', code: 'AMO', name: 'Amos', abbr: 'Am', nameEn: 'Amos', abbrEn: 'Amos', testament: 'AT', chaptersCount: 9 },
  { id: 'abdias', code: 'OBA', name: 'Abdias', abbr: 'Ab', nameEn: 'Obadiah', abbrEn: 'Obad', testament: 'AT', chaptersCount: 1 },
  { id: 'jonas', code: 'JON', name: 'Jonas', abbr: 'Jon', nameEn: 'Jonah', abbrEn: 'Jonah', testament: 'AT', chaptersCount: 4 },
  { id: 'michee', code: 'MIC', name: 'Michée', abbr: 'Mi', nameEn: 'Micah', abbrEn: 'Mic', testament: 'AT', chaptersCount: 7 },
  { id: 'nahum', code: 'NAH', name: 'Nahum', abbr: 'Na', nameEn: 'Nahum', abbrEn: 'Nah', testament: 'AT', chaptersCount: 3 },
  { id: 'habacuc', code: 'HAB', name: 'Habacuc', abbr: 'Ha', nameEn: 'Habakkuk', abbrEn: 'Hab', testament: 'AT', chaptersCount: 3 },
  { id: 'sophonie', code: 'ZEP', name: 'Sophonie', abbr: 'So', nameEn: 'Zephaniah', abbrEn: 'Zeph', testament: 'AT', chaptersCount: 3 },
  { id: 'aggee', code: 'HAG', name: 'Aggée', abbr: 'Ag', nameEn: 'Haggai', abbrEn: 'Hag', testament: 'AT', chaptersCount: 2 },
  { id: 'zacharie', code: 'ZEC', name: 'Zacharie', abbr: 'Za', nameEn: 'Zechariah', abbrEn: 'Zech', testament: 'AT', chaptersCount: 14 },
  { id: 'malachie', code: 'MAL', name: 'Malachie', abbr: 'Ml', nameEn: 'Malachi', abbrEn: 'Mal', testament: 'AT', chaptersCount: 4 },

  // Nouveau Testament / New Testament (27 books)
  { id: 'matthieu', code: 'MAT', name: 'Matthieu', abbr: 'Mt', nameEn: 'Matthew', abbrEn: 'Matt', testament: 'NT', chaptersCount: 28 },
  { id: 'marc', code: 'MAR', name: 'Marc', abbr: 'Mc', nameEn: 'Mark', abbrEn: 'Mark', testament: 'NT', chaptersCount: 16 },
  { id: 'luc', code: 'LUK', name: 'Luc', abbr: 'Lc', nameEn: 'Luke', abbrEn: 'Luke', testament: 'NT', chaptersCount: 24 },
  { id: 'jean', code: 'JOH', name: 'Jean', abbr: 'Jn', nameEn: 'John', abbrEn: 'John', testament: 'NT', chaptersCount: 21 },
  { id: 'actes', code: 'ACT', name: 'Actes des Apôtres', abbr: 'Ac', nameEn: 'Acts', abbrEn: 'Acts', testament: 'NT', chaptersCount: 28 },
  { id: 'romains', code: 'ROM', name: 'Romains', abbr: 'Rm', nameEn: 'Romans', abbrEn: 'Rom', testament: 'NT', chaptersCount: 16 },
  { id: '1corinthiens', code: '1CO', name: '1 Corinthiens', abbr: '1Co', nameEn: '1 Corinthians', abbrEn: '1 Cor', testament: 'NT', chaptersCount: 16 },
  { id: '2corinthiens', code: '2CO', name: '2 Corinthiens', abbr: '2Co', nameEn: '2 Corinthians', abbrEn: '2 Cor', testament: 'NT', chaptersCount: 13 },
  { id: 'galates', code: 'GAL', name: 'Galates', abbr: 'Ga', nameEn: 'Galatians', abbrEn: 'Gal', testament: 'NT', chaptersCount: 6 },
  { id: 'ephesiens', code: 'EPH', name: 'Éphésiens', abbr: 'Ép', nameEn: 'Ephesians', abbrEn: 'Eph', testament: 'NT', chaptersCount: 6 },
  { id: 'philippiens', code: 'PHI', name: 'Philippiens', abbr: 'Ph', nameEn: 'Philippians', abbrEn: 'Phil', testament: 'NT', chaptersCount: 4 },
  { id: 'colossiens', code: 'COL', name: 'Colossiens', abbr: 'Col', nameEn: 'Colossians', abbrEn: 'Col', testament: 'NT', chaptersCount: 4 },
  { id: '1thessaloniciens', code: '1TH', name: '1 Thessaloniciens', abbr: '1Th', nameEn: '1 Thessalonians', abbrEn: '1 Thess', testament: 'NT', chaptersCount: 5 },
  { id: '2thessaloniciens', code: '2TH', name: '2 Thessaloniciens', abbr: '2Th', nameEn: '2 Thessalonians', abbrEn: '2 Thess', testament: 'NT', chaptersCount: 3 },
  { id: '1timothee', code: '1TI', name: '1 Timothée', abbr: '1Tm', nameEn: '1 Timothy', abbrEn: '1 Tim', testament: 'NT', chaptersCount: 6 },
  { id: '2timothee', code: '2TI', name: '2 Timothée', abbr: '2Tm', nameEn: '2 Timothy', abbrEn: '2 Tim', testament: 'NT', chaptersCount: 4 },
  { id: 'tite', code: 'TIT', name: 'Tite', abbr: 'Tt', nameEn: 'Titus', abbrEn: 'Titus', testament: 'NT', chaptersCount: 3 },
  { id: 'philemon', code: 'PHM', name: 'Philémon', abbr: 'Phm', nameEn: 'Philemon', abbrEn: 'Phlm', testament: 'NT', chaptersCount: 1 },
  { id: 'hebreux', code: 'HEB', name: 'Hébreux', abbr: 'Hé', nameEn: 'Hebrews', abbrEn: 'Heb', testament: 'NT', chaptersCount: 13 },
  { id: 'jacques', code: 'JAM', name: 'Jacques', abbr: 'Jc', nameEn: 'James', abbrEn: 'Jas', testament: 'NT', chaptersCount: 5 },
  { id: '1pierre', code: '1PE', name: '1 Pierre', abbr: '1P', nameEn: '1 Peter', abbrEn: '1 Pet', testament: 'NT', chaptersCount: 5 },
  { id: '2pierre', code: '2PE', name: '2 Pierre', abbr: '2P', nameEn: '2 Peter', abbrEn: '2 Pet', testament: 'NT', chaptersCount: 3 },
  { id: '1jean', code: '1JO', name: '1 Jean', abbr: '1Jn', nameEn: '1 John', abbrEn: '1 John', testament: 'NT', chaptersCount: 5 },
  { id: '2jean', code: '2JO', name: '2 Jean', abbr: '2Jn', nameEn: '2 John', abbrEn: '2 John', testament: 'NT', chaptersCount: 1 },
  { id: '3jean', code: '3JO', name: '3 Jean', abbr: '3Jn', nameEn: '3 John', abbrEn: '3 John', testament: 'NT', chaptersCount: 1 },
  { id: 'jude', code: 'JUD', name: 'Jude', abbr: 'Jude', nameEn: 'Jude', abbrEn: 'Jude', testament: 'NT', chaptersCount: 1 },
  { id: 'apocalypse', code: 'REV', name: 'Apocalypse', abbr: 'Ap', nameEn: 'Revelation', abbrEn: 'Rev', testament: 'NT', chaptersCount: 22 },
];

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .trim();
}

type NkjvBookInput = {
  abbrev?: string;
  name?: string;
  chapters: string[][];
};

function resolveNkjvPath(): string | null {
  if (existsSync(NKJV_ASSET_JSON)) return NKJV_ASSET_JSON;
  if (existsSync(NKJV_ROOT_JSON)) return NKJV_ROOT_JSON;
  return null;
}

export function buildDatabase() {
  mkdirSync(dirname(TARGET_DB), { recursive: true });
  const db = new DatabaseSync(TARGET_DB);

  db.exec(`
    DROP TABLE IF EXISTS daily_verses;
    DROP TABLE IF EXISTS bible_verses_en;
    DROP TABLE IF EXISTS bible_verses;
    DROP TABLE IF EXISTS bible_books;

    CREATE TABLE bible_books (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      abbr TEXT NOT NULL,
      name_en TEXT NOT NULL DEFAULT '',
      abbr_en TEXT NOT NULL DEFAULT '',
      testament TEXT NOT NULL,
      chapters_count INTEGER NOT NULL,
      book_order INTEGER NOT NULL
    );

    CREATE TABLE bible_verses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id TEXT NOT NULL,
      chapter INTEGER NOT NULL,
      number INTEGER NOT NULL,
      text TEXT NOT NULL,
      text_normalized TEXT NOT NULL,
      FOREIGN KEY (book_id) REFERENCES bible_books(id)
    );

    CREATE TABLE bible_verses_en (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id TEXT NOT NULL,
      chapter INTEGER NOT NULL,
      number INTEGER NOT NULL,
      text TEXT NOT NULL,
      text_normalized TEXT NOT NULL,
      FOREIGN KEY (book_id) REFERENCES bible_books(id)
    );

    CREATE INDEX idx_verses_lookup ON bible_verses(book_id, chapter, number);
    CREATE INDEX idx_verses_norm ON bible_verses(text_normalized);
    CREATE INDEX idx_verses_en_lookup ON bible_verses_en(book_id, chapter, number);
    CREATE INDEX idx_verses_en_norm ON bible_verses_en(text_normalized);

    CREATE TABLE daily_verses (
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
    CREATE INDEX idx_daily_verses_date ON daily_verses(date);
  `);

  const insertBook = db.prepare(`
    INSERT INTO bible_books (id, code, name, abbr, name_en, abbr_en, testament, chapters_count, book_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const codeToId = new Map<string, string>();
  BIBLE_BOOKS.forEach((b, index) => {
    insertBook.run(b.id, b.code, b.name, b.abbr, b.nameEn, b.abbrEn, b.testament, b.chaptersCount, index + 1);
    codeToId.set(b.code, b.id);
  });

  const insertVerse = db.prepare(`
    INSERT INTO bible_verses (book_id, chapter, number, text, text_normalized)
    VALUES (?, ?, ?, ?, ?)
  `);

  const raw = readFileSync(SOURCE_TXT, 'utf-8');
  const lines = raw.split(/\r?\n/);

  db.exec('BEGIN TRANSACTION');
  let count = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const firstSpace = trimmed.indexOf(' ');
    if (firstSpace === -1) continue;
    const code = trimmed.slice(0, firstSpace);
    const rest = trimmed.slice(firstSpace + 1);
    const secondSpace = rest.indexOf(' ');
    if (secondSpace === -1) continue;
    const ref = rest.slice(0, secondSpace);
    const text = rest.slice(secondSpace + 1).trim();

    const [chapStr, verseStr] = ref.split(':');
    const chapter = parseInt(chapStr, 10);
    const number = parseInt(verseStr, 10);
    const bookId = codeToId.get(code);

    if (!bookId) {
      throw new Error(`Code VPL inconnu: ${code}`);
    }

    insertVerse.run(bookId, chapter, number, text, normalizeText(text));
    count++;
  }
  db.exec('COMMIT');

  let nkjvCount = 0;
  const nkjvPath = resolveNkjvPath();
  if (nkjvPath) {
    const nkjvBooks = JSON.parse(readFileSync(nkjvPath, 'utf-8').replace(/^\uFEFF/, '')) as NkjvBookInput[];
    if (!Array.isArray(nkjvBooks) || nkjvBooks.length !== BIBLE_BOOKS.length) {
      throw new Error(`en_nkjv.json invalide : ${Array.isArray(nkjvBooks) ? nkjvBooks.length : 'non-array'} livres au lieu de ${BIBLE_BOOKS.length}.`);
    }
    const insertEnVerse = db.prepare(`
      INSERT INTO bible_verses_en (book_id, chapter, number, text, text_normalized)
      VALUES (?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN TRANSACTION');
    for (let i = 0; i < BIBLE_BOOKS.length; i++) {
      const canonical = BIBLE_BOOKS[i];
      const book = nkjvBooks[i];
      if (!Array.isArray(book?.chapters) || book.chapters.length !== canonical.chaptersCount) {
        throw new Error(`en_nkjv.json chapitre invalide pour ${canonical.nameEn}: ${book?.chapters?.length} vs ${canonical.chaptersCount}.`);
      }
      for (let c = 0; c < book.chapters.length; c++) {
        const chapterVerses = book.chapters[c];
        if (!Array.isArray(chapterVerses) || !chapterVerses.length) {
          throw new Error(`en_nkjv.json chapitre vide: ${canonical.nameEn} ${c + 1}`);
        }
        for (let v = 0; v < chapterVerses.length; v++) {
          const text = typeof chapterVerses[v] === 'string' ? chapterVerses[v].trim() : '';
          if (!text) {
            throw new Error(`en_nkjv.json verset vide: ${canonical.nameEn} ${c + 1}:${v + 1}`);
          }
          insertEnVerse.run(canonical.id, c + 1, v + 1, text, normalizeText(text));
          nkjvCount++;
        }
      }
    }
    db.exec('COMMIT');
  }

  console.log(`Base de données biblique générée avec succès : ${count} versets LSG + ${nkjvCount} versets NKJV dans ${TARGET_DB}`);
  db.close();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildDatabase();
}
