// Refresh the bundled Lichess opening dataset from upstream.
//
// Used by the stable release workflow before the build, so a tagged release
// ships the latest opening names. Downloads the five TSV files, validates the
// TSV structure and every move sequence (replayed with chessops), writes them
// together with the upstream revision, and reports whether anything changed.
//
// Usage: node scripts/update-openings.mjs
//   Writes changed=true|false to $GITHUB_OUTPUT when set.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

import { defaultPosition } from 'chessops/variant';
import { parseSan } from 'chessops/san';

const FILES = ['a', 'b', 'c', 'd', 'e'];
const RAW = 'https://raw.githubusercontent.com/lichess-org/chess-openings/master';
const API = 'https://api.github.com/repos/lichess-org/chess-openings/commits/master';
const DIR = 'assets/openings';

/** Replay one PGN movetext; throws on the first illegal or unparsable move. */
const replay = (pgn, where) => {
  const pos = defaultPosition('chess');
  for (const token of pgn.split(/\s+/)) {
    if (!token || /^\d+\.+$/.test(token) || token === '*') continue;
    const san = token.replace(/^\d+\.+/, '');
    if (!san || san === '...') continue;
    if (san === '1-0' || san === '0-1' || san === '1/2-1/2') break;
    const move = parseSan(pos, san);
    if (!move) throw new Error(`${where}: illegal move '${san}'`);
    pos.play(move);
  }
};

const validate = (text, file) => {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== 'eco\tname\tpgn') {
    throw new Error(`${file}.tsv: missing 'eco\\tname\\tpgn' header`);
  }
  let rows = 0;
  for (const [index, line] of lines.slice(1).entries()) {
    if (!line.trim()) continue;
    const columns = line.split('\t');
    if (columns.length !== 3) {
      throw new Error(`${file}.tsv:${index + 2}: expected 3 tab-separated columns`);
    }
    const [eco, name, pgn] = columns;
    if (!/^[A-E]\d\d$/.test(eco)) throw new Error(`${file}.tsv:${index + 2}: bad ECO '${eco}'`);
    if (!name.trim()) throw new Error(`${file}.tsv:${index + 2}: empty name`);
    replay(pgn, `${file}.tsv:${index + 2}`);
    rows += 1;
  }
  if (rows < 100) throw new Error(`${file}.tsv: suspiciously few rows (${rows})`);
  return rows;
};

const fetchText = async url => {
  const response = await fetch(url, { headers: { 'User-Agent': 'knightmare-opening-update' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
};

// Git may check files out with CRLF on Windows; the dataset itself is LF.
const normalize = text => text.replace(/\r\n/g, '\n');

const upToDate = async path =>
  existsSync(path) && normalize(await readFile(path, 'utf8'));

const revision = (await (async () => {
  try {
    return (await (await fetch(API, { headers: { 'User-Agent': 'knightmare-opening-update' } })).json()).sha;
  } catch {
    return undefined;
  }
})()) ?? 'unknown';

await mkdir(DIR, { recursive: true });
let changed = false;
let total = 0;
for (const file of FILES) {
  const path = `${DIR}/${file}.tsv`;
  const text = await fetchText(`${RAW}/${file}.tsv`);
  total += validate(text, file);
  if ((await upToDate(path)) !== normalize(text)) {
    await writeFile(path, text);
    changed = true;
  }
}
const revisionPath = `${DIR}/REVISION`;
const revisionText = `${revision}\n`;
if ((await upToDate(revisionPath)) !== normalize(revisionText)) {
  await writeFile(revisionPath, revisionText);
  changed = true;
}

console.log(`[openings] ${total} openings, upstream revision ${revision}, changed=${changed}`);
if (process.env.GITHUB_OUTPUT) {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}
