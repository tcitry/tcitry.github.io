import assert from 'node:assert/strict';
import test from 'node:test';
import { adoptDocsFolderParents, missingDocsSectionDirectories } from '../scripts/lib/docs-folders.mjs';

test('every public docs folder without an index is synthesized, including nested folders', () => {
  const sources = [
    'docs/_index.md',
    'docs/AI/_index.md',
    'docs/AI/article.md',
    'docs/AI/Skills/guide.md',
    'docs/Cloudflare/Workers/runtime.md',
    'docs/Apple/SwiftUI/View/_index.mdx',
    'docs/Apple/SwiftUI/View/rounded.md',
    'posts/2026/note.md',
    'weekly/2026/_index.md',
  ];
  assert.deepEqual(missingDocsSectionDirectories(sources), [
    'docs/AI/Skills',
    'docs/Apple',
    'docs/Apple/SwiftUI',
    'docs/Cloudflare',
    'docs/Cloudflare/Workers',
  ]);
});

test('a new nested folder adopts only the pages that lived in an ancestor section', () => {
  const skills = { id: '@section:docs/AI/Skills', source: 'docs/AI/Skills/_index.md', url: '/docs/AI/Skills/', kind: 'section', section: 'docs', parent: '/docs/AI/' };
  const ai = { id: 'docs/AI/_index.md', source: 'docs/AI/_index.md', url: '/docs/AI/', kind: 'section', section: 'docs', parent: '/docs/' };
  const guide = { id: 'docs/AI/Skills/guide.md', source: 'docs/AI/Skills/guide.md', url: '/docs/AI/Skills/guide/', kind: 'page', section: 'docs', parent: '/docs/AI/' };
  const moved = { id: 'docs/AI/Skills/moved.md', source: 'docs/AI/Skills/moved.md', url: '/docs/Other/moved/', kind: 'page', section: 'docs', parent: '/docs/Other/' };
  adoptDocsFolderParents([ai, skills, guide, moved]);
  assert.equal(skills.parent, '/docs/AI/');
  assert.equal(guide.parent, '/docs/AI/Skills/');
  assert.equal(moved.parent, '/docs/Other/');
});

test('an authored docs index is kept and hidden paths are absent from the public source list', () => {
  const sources = ['docs/Git/_index.md', 'docs/Git/commands.md', 'docs/App/ios.md'];
  assert.deepEqual(missingDocsSectionDirectories(sources), ['docs', 'docs/App']);
});
