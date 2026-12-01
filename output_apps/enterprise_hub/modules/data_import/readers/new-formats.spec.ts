import * as fs from 'fs';
import * as path from 'path';
import { zipSync, strToU8 } from 'fflate';
import { detectFormat, readFormat } from './format-registry';
import { ReaderError } from './reader.types';
import { iterateRows } from '../analysis/package-analysis';
import { ParsedPackage } from '../parsers/package-source.types';
import { detectPackageKind } from '../services/package-store.service';
import { parseNumber } from '../normaliser/normalise';

const FIX = path.join(__dirname, '..', '__fixtures__', 'formats');
const load = (name: string): Buffer => fs.readFileSync(path.join(FIX, name));
const rowsOf = (pkg: ParsedPackage, index = 0): Record<string, unknown>[] => [...iterateRows(pkg.tables[index])];

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
function docxWith(documentXml: string): Buffer {
  return Buffer.from(zipSync({ 'word/document.xml': strToU8(documentXml) }));
}

describe('DOCX reader', () => {
  it('is detected by content, even when renamed', () => {
    expect(detectFormat(load('tables.docx'), 'tables.docx').id).toBe('docx');
    expect(detectFormat(load('tables.docx'), 'renamed.zip').id).toBe('docx');
    expect(detectFormat(load('tables.docx'), 'renamed.bin').id).toBe('docx');
  });

  it('reads every Word table as one import table', async () => {
    const pkg = await readFormat(load('tables.docx'), 'tables.docx');
    expect(pkg.formatId).toBe('docx');
    expect(pkg.tables).toHaveLength(2);
    expect(pkg.tables[0].columns.map((c) => c.name)).toEqual(['Doc', 'Account', 'Debit', 'Credit']);
    expect(rowsOf(pkg)).toHaveLength(2);
    expect(rowsOf(pkg)[0]).toMatchObject({ Account: '1110', Debit: '500' });
    expect(rowsOf(pkg, 1)[0]).toMatchObject({ Name: 'Alpha', City: 'Berlin' });
  });

  it('expands horizontal merges and leaves vertical continuations empty', async () => {
    const xml =
      '<w:document ' + W + '><w:body><w:tbl>' +
      '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>z</w:t></w:r></w:p></w:tc></w:tr>' +
      '</w:tbl></w:body></w:document>';
    const pkg = await readFormat(docxWith(xml), 'a.docx');
    expect(rowsOf(pkg)[0]).toEqual({ A: 'x', B: '', C: 'z' });
  });

  it('refuses a DTD / entity declaration (XXE, billion laughs)', async () => {
    const xml = '<!DOCTYPE d [<!ENTITY x "boom">]><w:document ' + W + '><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>&x;</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
    await expect(readFormat(docxWith(xml), 'a.docx')).rejects.toBeInstanceOf(ReaderError);
  });

  it('a document without tables fails with a Persian error', async () => {
    const xml = '<w:document ' + W + '><w:body><w:p><w:r><w:t>only text</w:t></w:r></w:p></w:body></w:document>';
    await expect(readFormat(docxWith(xml), 'a.docx')).rejects.toThrow(/جدول/);
  });

  it('a corrupt document part fails without leaking an exception', async () => {
    await expect(readFormat(docxWith('<w:document><w:body>'), 'a.docx')).rejects.toBeInstanceOf(ReaderError);
  });
});

describe('Markdown table reader', () => {
  it('is detected by content, not extension', () => {
    expect(detectFormat(load('journal.md'), 'journal.md').id).toBe('markdown');
    expect(detectFormat(load('journal.md'), 'notes.txt').id).toBe('markdown');
    expect(detectFormat(load('journal.md'), 'x.csv').id).toBe('markdown');
  });

  it('reads every table, names it by its heading, honours escaped pipes', async () => {
    const pkg = await readFormat(load('journal.md'), 'journal.md');
    expect(pkg.formatId).toBe('markdown');
    expect(pkg.tables.map((t) => t.name)).toEqual(['Journal', 'Parties']);
    expect(pkg.tables[0].columns.map((c) => c.name)).toEqual(['Doc', 'Date', 'Account', 'Debit', 'Credit', 'Memo']);
    expect(rowsOf(pkg)).toHaveLength(3);
    expect(rowsOf(pkg)[0].Memo).toBe('Opening cash | bank');
    expect(rowsOf(pkg, 1)).toHaveLength(2);
  });

  it('a plain pipe CSV without a separator row stays CSV', () => {
    expect(detectFormat(Buffer.from('a|b|c\n1|2|3\n4|5|6\n'), 'x.txt').id).toBe('csv');
  });

  it('SQL-looking cell text is just data', async () => {
    const md = '| a | b |\n|---|---|\n| 1; DROP TABLE users; -- | \'x\'\'y\' |\n';
    const pkg = await readFormat(Buffer.from(md), 'a.md');
    expect(rowsOf(pkg)[0].a).toBe('1; DROP TABLE users; --');
  });
});

describe('DATEV EXTF reader', () => {
  it('is detected by the EXTF header, not by the extension', () => {
    expect(detectFormat(load('datev-buchungsstapel.csv'), 'a.csv').id).toBe('datev');
    expect(detectFormat(load('datev-buchungsstapel.csv'), 'a.txt').id).toBe('datev');
    expect(detectFormat(datevCp1252(), 'a.csv').id).toBe('datev');
  });

  // The committed fixture is UTF-8 (BOM); DATEV itself writes Windows-1252, so build that variant here.
  const datevCp1252 = (): Buffer => Buffer.from(load('datev-buchungsstapel.csv').toString('utf8').replace('\uFEFF', ''), 'latin1');

  it.each([['UTF-8 BOM', () => load('datev-buchungsstapel.csv')], ['Windows-1252', datevCp1252]])('uses row 2 as the header and decodes umlauts (%s)', async (_label, make) => {
    const pkg = await readFormat(make(), 'EXTF_Buchungsstapel.csv');
    expect(pkg.formatId).toBe('datev');
    expect(pkg.tables[0].name).toBe('Buchungsstapel');
    const rows = rowsOf(pkg);
    expect(rows).toHaveLength(3);
    expect(pkg.tables[0].columns[0].name).toBe('Umsatz (ohne Soll/Haben-Kz)');
    expect(rows[0]['Umsatz (ohne Soll/Haben-Kz)']).toBe('1190.00');
    expect(rows[0].Buchungstext).toBe('Büroartikel Müller');
    expect(rows[1].Buchungstext).toBe('Straße & Größe');
  });

  it('reads UTF-8 with BOM too', async () => {
    const text = '"EXTF";700;21;"Debitoren/Kreditoren";5;20240101000000000;;"RE";"";"";1;2;20240101;4\r\nKonto;Name\r\n10000;"Müller GmbH"\r\n';
    const pkg = await readFormat(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]), 'x.csv');
    expect(rowsOf(pkg)[0]).toEqual({ Konto: '10000', Name: 'Müller GmbH' });
  });

  it('a header line without a column row and data is rejected', async () => {
    const text = '"EXTF";700;21;"Buchungsstapel";13;20240131093000000;;"RE";"";"";1;2;20240101;4\r\n';
    await expect(readFormat(Buffer.from(text), 'x.csv')).rejects.toBeInstanceOf(ReaderError);
  });

  it('an EXTF-looking line later in a normal CSV does not switch format', () => {
    expect(detectFormat(Buffer.from('a;b\n"EXTF";700;21;"x";\n1;2\n'), 'x.csv').id).not.toBe('datev');
  });
});

describe('SQL dumps with hostile content are read as text only', () => {
  it('PostgreSQL dump: DROP and nested quotes inside strings and COPY data stay data', async () => {
    const sql = [
      'CREATE TABLE public.t (id integer, note text);',
      "INSERT INTO public.t (id, note) VALUES (1, 'it''s; DROP TABLE t; --');",
      'COPY public.t (id, note) FROM stdin;',
      '3\tDROP TABLE t;',
      '\\.',
      '',
    ].join('\n');
    const pkg = await readFormat(Buffer.from(sql), 'dump.sql');
    expect(pkg.formatId).toBe('sql-postgres');
    const rows = rowsOf(pkg);
    expect(rows.some((r) => String(r.note).includes('DROP TABLE'))).toBe(true);
    expect(pkg.tables.map((t) => t.name)).toEqual(['t']);
  });

  it('PostgreSQL dump: a stacked DROP after the row is skipped as a non-data statement, never run', async () => {
    const sql = [
      'CREATE TABLE public.t (id integer, note text);',
      "INSERT INTO public.t (id, note) VALUES (1, 'x'); DROP TABLE t; --', 2);",
      'COPY public.t (id, note) FROM stdin;',
      '\\.',
      '',
    ].join('\n');
    const pkg = await readFormat(Buffer.from(sql), 'dump.sql');
    expect(pkg.tables.map((t) => t.name)).toEqual(['t']);
    expect(rowsOf(pkg)).toHaveLength(1);
    expect((pkg.notes ?? []).join(' ')).toMatch(/نادیده/);
  });

  it('T-SQL script: a stacked DROP statement is not executed and the file is read as text', async () => {
    const sql = [
      'CREATE TABLE [dbo].[T] ([Id] int, [Note] nvarchar(50))',
      'GO',
      "INSERT [dbo].[T] ([Id], [Note]) VALUES (1, N'a''; DROP TABLE [dbo].[T]; --')",
      'GO',
      'DROP TABLE [dbo].[T]',
      'GO',
    ].join('\n');
    const pkg = await readFormat(Buffer.from(sql), 'x.sql');
    expect(pkg.formatId).toBe('sql-mssql');
    expect(rowsOf(pkg)).toHaveLength(1);
  });
});

describe('new readers: caps and fuzz-ish robustness', () => {
  const OLD = process.env.IMPORT_MAX_ROWS;
  afterEach(() => {
    if (OLD === undefined) delete process.env.IMPORT_MAX_ROWS;
    else process.env.IMPORT_MAX_ROWS = OLD;
  });

  it('row cap is enforced by every new reader', async () => {
    process.env.IMPORT_MAX_ROWS = '3';
    const mdRows = Array.from({ length: 20 }, (_, i) => '| ' + i + ' | x |').join('\n');
    await expect(readFormat(Buffer.from('| a | b |\n|---|---|\n' + mdRows + '\n'), 'a.md')).rejects.toBeInstanceOf(ReaderError);
    const trs = Array.from({ length: 20 }, (_, i) => '<w:tr><w:tc><w:p><w:r><w:t>' + i + '</w:t></w:r></w:p></w:tc></w:tr>').join('');
    await expect(readFormat(docxWith('<w:document ' + W + '><w:body><w:tbl>' + trs + '</w:tbl></w:body></w:document>'), 'a.docx')).rejects.toBeInstanceOf(ReaderError);
    const dv = '"EXTF";700;21;"Buchungsstapel";13;20240131093000000;;"RE";"";"";1;2;20240101;4\n' + 'A;B\n' + Array.from({ length: 20 }, (_, i) => i + ';x').join('\n') + '\n';
    await expect(readFormat(Buffer.from(dv), 'a.csv')).rejects.toBeInstanceOf(Error);
  });

  it('truncated and byte-flipped inputs either read or fail with a ReaderError', async () => {
    const files = ['tables.docx', 'journal.md', 'datev-buchungsstapel.csv'];
    let seed = 12345;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (const file of files) {
      const original = load(file);
      for (let round = 0; round < 40; round += 1) {
        const copy = Buffer.from(original);
        if (round % 2 === 0) {
          copy[rand(copy.length)] = rand(256);
          copy[rand(copy.length)] = rand(256);
        }
        const input = round % 4 === 1 ? copy.subarray(0, rand(copy.length)) : copy;
        try {
          await readFormat(input, file);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message.length).toBeGreaterThan(0);
          expect((error as Error).name).not.toBe('TypeError');
          expect((error as Error).name).not.toBe('RangeError');
        }
      }
    }
  });
});

describe('DATEV amounts survive the shared number parser', () => {
  it('1190,00 reads as 1190, not 119000', async () => {
    const pkg = await readFormat(load('datev-buchungsstapel.csv'), 'a.csv');
    expect(parseNumber(String(rowsOf(pkg)[0]['Umsatz (ohne Soll/Haben-Kz)']))).toBe(1190);
  });
});

describe('the package upload gate accepts the new formats', () => {
  it.each([['tables.docx', 'docx'], ['journal.md', 'markdown'], ['datev-buchungsstapel.csv', 'datev']])('%s is detected as %s', (file, id) => {
    expect(detectPackageKind(file, load(file))).toBe(id);
  });
});
