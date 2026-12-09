import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument, stripMarkdown } from '@/engine/knowledge/parse';
import { kindFromName, UnsupportedFileError } from '@/engine/knowledge/types';

const dir = join(process.cwd(), 'tests/engine/fixtures/files');
const bytes = (name: string) => new Uint8Array(readFileSync(join(dir, name)));
const enc = (s: string) => new TextEncoder().encode(s);

describe('parseDocument', () => {
  it('parses a PDF page by page with page numbers', async () => {
    const doc = await parseDocument('sample.pdf', 'pdf', bytes('sample.pdf'));
    expect(doc.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(doc.pages[0]!.text).toContain('Quarterly revenue grew 18 percent');
    expect(doc.pages[1]!.text).toContain('Pro costs 49 dollars per seat');
  });

  it('parses a DOCX as one page-less block', async () => {
    const doc = await parseDocument('sample.docx', 'docx', bytes('sample.docx'));
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]!.page).toBeNull();
    expect(doc.pages[0]!.text).toContain('Onboarding takes three weeks');
    expect(doc.pages[0]!.text).toContain('security review happens every Friday');
  });

  it('decodes TXT as UTF-8 and normalizes whitespace', async () => {
    const doc = await parseDocument('a.txt', 'txt', enc('\uFEFFHello   café\r\n\r\n\r\n\tworld  '));
    expect(doc.pages).toEqual([{ page: null, text: 'Hello café\n\nworld' }]);
  });

  it('strips markdown markup lightly', async () => {
    const md =
      '# Title\n\nSome **bold** and _em_ text with a [link](http://x.y).\n\n- item one\n- item `two`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
    const doc = await parseDocument('a.md', 'md', enc(md));
    const text = doc.pages[0]!.text;
    expect(text).toContain('Title');
    expect(text).toContain('Some bold and em text with a link.');
    expect(text).toContain('item one');
    expect(text).toContain('item two');
    expect(text).not.toMatch(/[#*`[\]|]/);
    expect(stripMarkdown('![alt text](img.png)')).toBe('alt text');
  });

  it('returns no pages for empty text', async () => {
    expect((await parseDocument('e.txt', 'txt', enc('   \n '))).pages).toEqual([]);
  });

  it('rejects unsupported kinds', async () => {
    await expect(parseDocument('x.xlsx', 'xlsx' as never, enc('x'))).rejects.toBeInstanceOf(UnsupportedFileError);
  });
});

describe('kindFromName', () => {
  it('maps extensions case-insensitively', () => {
    expect(kindFromName('C:\\docs\\Report.PDF')).toBe('pdf');
    expect(kindFromName('notes.md')).toBe('md');
    expect(kindFromName('notes.markdown')).toBe('md');
    expect(kindFromName('a.docx')).toBe('docx');
    expect(kindFromName('a.doc')).toBeNull();
    expect(kindFromName('noext')).toBeNull();
  });
});
