import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { adoptDocsFolderParents } from '../scripts/lib/docs-folders.mjs';

test('content preparation does not synthesize docs folder overview pages', () => {
  const source = readFileSync(new URL('../scripts/prepare-content.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /missingDocsSectionDirectories/);
  assert.doesNotMatch(source, /overview route for its children/);
  assert.match(source, /no synthetic overview route/);
});

test('a nested folder adopts only the pages that lived in an ancestor section', () => {
  const skills = { id: '@section:docs/AI/Skills', source: 'docs/AI/Skills/_index.md', url: '/docs/AI/Skills/', kind: 'section', section: 'docs', parent: '/docs/AI/' };
  const ai = { id: 'docs/AI/_index.md', source: 'docs/AI/_index.md', url: '/docs/AI/', kind: 'section', section: 'docs', parent: '/docs/' };
  const guide = { id: 'docs/AI/Skills/guide.md', source: 'docs/AI/Skills/guide.md', url: '/docs/AI/Skills/guide/', kind: 'page', section: 'docs', parent: '/docs/AI/' };
  const moved = { id: 'docs/AI/Skills/moved.md', source: 'docs/AI/Skills/moved.md', url: '/docs/Other/moved/', kind: 'page', section: 'docs', parent: '/docs/Other/' };
  adoptDocsFolderParents([ai, skills, guide, moved]);
  assert.equal(skills.parent, '/docs/AI/');
  assert.equal(guide.parent, '/docs/AI/Skills/');
  assert.equal(moved.parent, '/docs/Other/');
});

test('a docs page without a section file is not given a parent that does not exist', () => {
  const guide = { id: 'docs/AI/Skills/guide.md', source: 'docs/AI/Skills/guide.md', url: '/docs/AI/Skills/guide/', kind: 'page', section: 'docs', parent: '/docs/AI/' };
  const ai = { id: 'docs/AI/_index.md', source: 'docs/AI/_index.md', url: '/docs/AI/', kind: 'section', section: 'docs', parent: '/docs/' };
  adoptDocsFolderParents([ai, guide]);
  assert.equal(guide.parent, '/docs/AI/');
});
