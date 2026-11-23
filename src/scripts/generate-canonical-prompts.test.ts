import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generate, locatePiece, parseCanonical } from './generate-canonical-prompts.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const block = (id: string, text: string, printed = sha(text), keyed = '') =>
  `## ${id} · Test block\n\n- Goes into: somewhere\n- Rule: Exact, word for word\n- sha256: \`${printed}\`\n\n\`\`\`\`text\n${text}\n\`\`\`\`\n${keyed}\n---\n\n`;

describe('generate-canonical-prompts', () => {
  test('copies each block byte for byte with its printed hash, and cuts keyed pieces as whole lines', () => {
    const text = 'alpha: first line\nbeta: second line\n  continued';
    const keyed = `| Key | sha256 (first 12) |\n|---|---|\n| piece.alpha | \`${sha('alpha: first line').slice(0, 12)}\` |\n| piece.beta | \`${sha('beta: second line\n  continued').slice(0, 12)}\` |\n`;
    const md = `# Title\n\n${block('X.one', text, sha(text), keyed)}${block('X.two', 'Plain "quoted" text.')}`;
    const out = generate(md, 'test.md');
    assert.match(out, /Generated from CONTENT_V3_PROMPTS_CANONICAL\.md\. Do not edit by hand\./);
    assert.ok(out.includes(JSON.stringify(text)));
    assert.ok(out.includes(JSON.stringify('beta: second line\n  continued')));
    assert.deepEqual(locatePiece(text, sha('beta: second line\n  continued').slice(0, 12))?.lines, [2, 3]);
    assert.equal(parseCanonical(md).length, 2);
  });

  test('refuses a block whose text does not reproduce the printed hash', () => {
    const md = block('X.bad', 'edited text', sha('original text'));
    assert.throws(() => generate(md, 'bad.md'), /X\.bad: text hashes to/);
  });

  test('refuses CR line breaks and a keyed piece that cannot be found', () => {
    assert.throws(() => generate('## X · t\r\n', 'crlf.md'), /CR line breaks/);
    const md = block('X.k', 'one line', sha('one line'), '| piece.k | `000000000000` |\n');
    assert.throws(() => generate(md, 'k.md'), /keyed piece piece\.k/);
  });
});
