// Catches English text written straight into a screen (docs/design.md §44 "直書きの文言を検出するテスト"):
// a JSX text with a Latin letter, or a string literal in `aria-label` / `title` / `placeholder` / `alt` / `aria-valuetext`
// (also the literals inside the expression of such an attribute, or of a child).
// `UNTRANSLATED_FILES` is empty now (every screen is translated): a new screen is written through the
// dictionary (`useT`), and this test fails for an English text written straight into it. Texts built in
// `lib/` are not looked at: an AST cannot tell them from other strings, so a change that adds one
// words it through the dictionary by eye.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '..');

/** Attributes whose string is read by a person. */
const TEXT_ATTRIBUTES = new Set(['aria-label', 'title', 'placeholder', 'alt', 'aria-valuetext']);

/** Words that stay as they are in every language (proper nouns, file and key names); left out of a text
 * before looking for letters. Keep this short. */
const ALLOWED_WORDS = ['serpiff', 'GitHub', '[lsp.servers.typescript].command'];

/** Files not translated yet (relative to `web/src`, with `/`). Empty: every screen goes through the
 * dictionary, and a new screen is written through it from the start. */
const UNTRANSLATED_FILES: readonly string[] = [];

/** Whether `rel` (relative to `web/src`, with `/`) is outside the check: tests, stories, the dictionary, the legal page. */
function isExcluded(rel: string): boolean {
  return /\.(test|spec)\.tsx?$/.test(rel) || /\.stories\.tsx$/.test(rel) || rel.startsWith('i18n/') || rel.startsWith('legal/');
}

function listTsx(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listTsx(full, out);
    else if (entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** Whether `text` still has a Latin letter once HTML entities and the allowed words are taken out. */
function hasEnglish(text: string): boolean {
  let rest = text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, ' ');
  for (const word of ALLOWED_WORDS) rest = rest.split(word).join(' ');
  return /[A-Za-z]/.test(rest);
}

/** The string literals an expression can show as is: the literal itself, the static parts of a template, both
 * branches of `?:`, the right side of `&&`, both sides of `||` / `??`. A comparison (`===` and the like) is not
 * followed: its literals are values to compare with, not text. */
function literalTexts(expr: ts.Expression): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return [expr.text];
  if (ts.isTemplateExpression(expr)) return [[expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)].join(' ')];
  if (ts.isParenthesizedExpression(expr)) return literalTexts(expr.expression);
  if (ts.isConditionalExpression(expr)) return [...literalTexts(expr.whenTrue), ...literalTexts(expr.whenFalse)];
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return literalTexts(expr.right);
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return [...literalTexts(expr.left), ...literalTexts(expr.right)];
  }
  return [];
}

interface Finding {
  line: number;
  text: string;
}

export function findHardcodedText(file: string, source: string): Finding[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Finding[] = [];
  const add = (node: ts.Node, text: string) => {
    found.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: text.trim().replace(/\s+/g, ' ') });
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) {
      if (hasEnglish(node.text)) add(node, node.text);
    } else if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && TEXT_ATTRIBUTES.has(node.name.text) && node.initializer) {
      const init = node.initializer;
      const texts = ts.isJsxExpression(init) ? (init.expression ? literalTexts(init.expression) : []) : literalTexts(init);
      for (const text of texts) if (hasEnglish(text)) add(node, text);
    } else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      for (const text of literalTexts(node.expression)) if (hasEnglish(text)) add(node, text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function scan(): Map<string, Finding[]> {
  const result = new Map<string, Finding[]>();
  for (const full of listTsx(SRC)) {
    const rel = path.relative(SRC, full).split(path.sep).join('/');
    if (isExcluded(rel)) continue;
    const findings = findHardcodedText(full, fs.readFileSync(full, 'utf8'));
    if (findings.length > 0) result.set(rel, findings);
  }
  return result;
}

describe('findHardcodedText', () => {
  const find = (src: string) => findHardcodedText('x.tsx', src).map((f) => f.text);

  it('finds a JSX text with a letter', () => {
    expect(find('const a = <p>Hello <b>world</b></p>;')).toEqual(['Hello', 'world']);
  });

  it('skips whitespace, symbols, expressions, entities and allowed words', () => {
    expect(find('const a = <p> · {x} &nbsp; 12 / 30 <b>serpiff</b> GitHub</p>;')).toEqual([]);
  });

  it('finds the text attributes, as a string, an expression or a template', () => {
    expect(find('const a = <i aria-label="Close" title={\'Open\'} placeholder={`Name`} alt={`x ${y} z`} />;')).toEqual(['Close', 'Open', 'Name', 'x z']);
  });

  it('finds the literals inside an attribute or child expression', () => {
    expect(find("const a = <i title={a ? 'X' : 'Y'} aria-valuetext={b || 'Z'}>{'C'}{c && 'D'}{(d ?? 'E')}</i>;")).toEqual(['X', 'Y', 'Z', 'C', 'D', 'E']);
  });

  it('does not follow a comparison, nor the left of &&', () => {
    expect(find("const a = <i>{a === 'x' && <I />}{b !== 'y' ? <J /> : null}{'x' && <K />}</i>;")).toEqual([]);
  });

  it('skips other attributes and non-literal values', () => {
    expect(find('const a = <i className="big" data-x="Close" title={t(\'k\')} aria-label={label} alt="" />;')).toEqual([]);
  });
});

describe('hardcoded texts in screens', () => {
  const found = scan();

  it('are only in files not translated yet', () => {
    const lines = [...found]
      .filter(([rel]) => !UNTRANSLATED_FILES.includes(rel))
      .flatMap(([rel, findings]) => findings.map((f) => `${rel}:${f.line}: ${f.text}`));
    expect(lines, 'Write these through the dictionary (useT), or add the file to UNTRANSLATED_FILES').toEqual([]);
  });

  it('are still in every file of UNTRANSLATED_FILES (take a translated file off the list)', () => {
    expect(UNTRANSLATED_FILES.filter((rel) => !found.has(rel))).toEqual([]);
  });
});
