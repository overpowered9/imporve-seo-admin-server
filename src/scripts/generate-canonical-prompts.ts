/**
 * Generates src/services/content-v3/canonical-prompts.generated.ts from the lead's canonical prompt
 * file (CONTENT_V3_PROMPTS_CANONICAL.md, "Content v3: prompt drafts", Nathan, 25 Oct 2026).
 *
 *   npm run prompts:generate -- /path/to/CONTENT_V3_PROMPTS_CANONICAL.md
 *
 * Every ````text block is copied byte for byte (JSON-escaped), with the sha256 the canonical file
 * prints above it. Keyed pieces (the per-key tables under the blueprint and niche blocks) are cut
 * from their block as whole lines, located by the first-12 hash the table prints. The script fails
 * (exit 1) when any block or piece does not reproduce its printed hash, so a hand-edited or
 * corrupted source can never be generated into the product.
 *
 * Hash rule (canonical file): sha256 of the UTF-8 text, LF line breaks, no trailing newline.
 * The generated file embeds every expected hash, so the product does not depend on the source file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export interface ParsedBlock {
  id: string;
  title: string;
  rule: string;
  goes_into: string;
  sha256: string;
  text: string;
  keyed: Array<{ key: string; h12: string }>;
}

export function parseCanonical(md: string): ParsedBlock[] {
  if (md.includes('\r')) throw new Error('canonical file has CR line breaks; LF only');
  const re = /^## ([A-Za-z0-9_.]+) · ([^\n]*)\n([\s\S]*?)^- sha256: `([0-9a-f]{64})`\n\n````text\n([\s\S]*?)\n````\n([\s\S]*?)(?=^---$|^## |(?![\s\S]))/gm;
  const out: ParsedBlock[] = [];
  for (const m of md.matchAll(re)) {
    const meta = m[3];
    out.push({
      id: m[1],
      title: m[2].trim(),
      rule: /- Rule: (\w+)/.exec(meta)?.[1] ?? '',
      goes_into: /- Goes into: (.*)/.exec(meta)?.[1]?.trim() ?? '',
      sha256: m[4],
      text: m[5],
      keyed: [...m[6].matchAll(/^\| ([a-z_.]+) \| `([0-9a-f]{12})` \|$/gm)].map((k) => ({ key: k[1], h12: k[2] })),
    });
  }
  return out;
}

/** The whole-line run of the block whose hash starts with h12 (the canonical tables' rule). */
export function locatePiece(text: string, h12: string): { text: string; lines: [number, number] } | null {
  const L = text.split('\n');
  for (let i = 0; i < L.length; i++) {
    for (let j = i; j < L.length; j++) {
      const s = L.slice(i, j + 1).join('\n');
      if (sha(s).startsWith(h12)) return { text: s, lines: [i + 1, j + 1] };
    }
  }
  return null;
}

export function generate(md: string, sourceName: string): string {
  const blocks = parseCanonical(md);
  const fences = (md.match(/^````text$/gm) ?? []).length;
  if (!blocks.length || blocks.length !== fences) throw new Error(`parsed ${blocks.length} blocks but the file has ${fences} text fences`);
  const pieces: Array<{ key: string; block: string; sha256: string; text: string; lines: [number, number] }> = [];
  for (const b of blocks) {
    const got = sha(b.text);
    if (got !== b.sha256) throw new Error(`${b.id}: text hashes to ${got}, the file prints ${b.sha256}`);
    for (const k of b.keyed) {
      const p = locatePiece(b.text, k.h12);
      if (!p) throw new Error(`${b.id}: keyed piece ${k.key} (${k.h12}) not found as whole lines`);
      pieces.push({ key: k.key, block: b.id, sha256: sha(p.text), text: p.text, lines: p.lines });
    }
  }
  const src = sha(md.endsWith('\n') ? md : `${md}\n`);
  const lines: string[] = [];
  lines.push('/* eslint-disable */');
  lines.push('/**');
  lines.push(' * Generated from CONTENT_V3_PROMPTS_CANONICAL.md. Do not edit by hand.');
  lines.push(' *');
  lines.push(` * Source file: ${sourceName}, sha256 ${src}.`);
  lines.push(' * Generator: src/scripts/generate-canonical-prompts.ts (npm run prompts:generate -- <file>).');
  lines.push(' * Every text is the canonical block byte for byte; every sha256 is the one the canonical file prints');
  lines.push(' * (blocks) or the hash of the whole lines its per-key tables point at (pieces). The verify command');
  lines.push(' * (npm run prompts:verify) compares what the product actually uses against these hashes.');
  lines.push(' */');
  lines.push('');
  lines.push(`export const CANONICAL_SOURCE_SHA256 = ${JSON.stringify(src)};`);
  lines.push('');
  lines.push("export type CanonicalRule = 'Exact' | 'Structure' | 'Reference';");
  lines.push('export interface CanonicalBlock { readonly id: string; readonly title: string; readonly rule: CanonicalRule; readonly goes_into: string; readonly sha256: string; readonly text: string }');
  lines.push('export interface CanonicalPiece { readonly key: string; readonly block: string; readonly sha256: string; readonly lines: readonly [number, number]; readonly text: string }');
  lines.push('');
  lines.push('export const CANONICAL_BLOCKS = {');
  for (const b of blocks) {
    lines.push(`  ${JSON.stringify(b.id)}: { id: ${JSON.stringify(b.id)}, title: ${JSON.stringify(b.title)}, rule: ${JSON.stringify(b.rule)}, goes_into: ${JSON.stringify(b.goes_into)}, sha256: ${JSON.stringify(b.sha256)}, text: ${JSON.stringify(b.text)} },`);
  }
  lines.push('} as const satisfies Readonly<Record<string, CanonicalBlock>>;');
  lines.push('');
  lines.push('export const CANONICAL_PIECES = {');
  for (const p of pieces) {
    lines.push(`  ${JSON.stringify(p.key)}: { key: ${JSON.stringify(p.key)}, block: ${JSON.stringify(p.block)}, sha256: ${JSON.stringify(p.sha256)}, lines: [${p.lines[0]}, ${p.lines[1]}], text: ${JSON.stringify(p.text)} },`);
  }
  lines.push('} as const satisfies Readonly<Record<string, CanonicalPiece>>;');
  lines.push('');
  lines.push('export type CanonicalBlockId = keyof typeof CANONICAL_BLOCKS;');
  lines.push('export type CanonicalPieceKey = keyof typeof CANONICAL_PIECES;');
  lines.push('');
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npm run prompts:generate -- /path/to/CONTENT_V3_PROMPTS_CANONICAL.md');
    process.exit(1);
  }
  try {
    const md = fs.readFileSync(file, 'utf8');
    const out = generate(md, path.basename(file));
    const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../services/content-v3/canonical-prompts.generated.ts');
    fs.writeFileSync(target, out);
    const blocks = parseCanonical(md);
    console.log(`wrote ${path.relative(process.cwd(), target)}: ${blocks.length} blocks, ${blocks.reduce((n, b) => n + b.keyed.length, 0)} keyed pieces, every hash reproduced`);
  } catch (e) {
    console.error(`prompts:generate failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
