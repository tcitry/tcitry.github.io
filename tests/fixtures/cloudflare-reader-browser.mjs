import { join } from 'node:path';
import { build } from 'esbuild';

// Bundled in memory for the loopback browser only. Keep the Clerk provider
// mounted and attach the reader to exactly the session used for /me.
export async function buildClerkFixture(root, pk) {
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: ['tests/fixtures/cloudflare-reader-browser.tsx'],
    plugins: [{
      name: 'isolated-worker-reader',
      setup(builder) {
        builder.onResolve({filter: /^\.\/reader-hooks(?:-panels)?$/}, () => ({
          path: join(root, 'src/components/reader/worker-reader-hooks.tsx'),
        }));
      },
    }],
    write: false, outfile: 'test.js', metafile: true, logLevel: 'silent',
    jsx: 'automatic', bundle: true, platform: 'browser', format: 'esm',
    define: {
      'import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY': JSON.stringify(pk),
      'import.meta.env.DEV': 'false', 'process.env.NODE_ENV': '"production"',
    },
  });
  if (Object.keys(bundle.metafile.inputs).some(file => /(^|\/)convex\/|\/reader-hooks(?:-panels)?\.tsx$/.test(file))) {
    throw Error('UNEXPECTED_CONVEX_IMPORT');
  }
  return {
    js: bundle.outputFiles.find(file => file.path.endsWith('.js')).text,
    css: bundle.outputFiles.find(file => file.path.endsWith('.css')).text,
  };
}

export async function verifyReaderUi(page, index, stage) {
  const title = '合成阅读样例 ' + (index + 1);
  const note = '合成笔记 ' + (index + 1);
  const status = index ? '已精读' : '已细读';
  const marks = page.locator('[data-reading-marks]');
  const notes = page.locator('[data-text-annotations]');
  const button = name => page.getByRole('button', {name, exact: true});
  const choose = async (label, current, next) => {
    await button(label + '：' + current).click();
    await page.getByRole('menuitemradio', {name: next, exact: true}).click();
    await button(label + '：' + next).waitFor();
  };

  stage('empty');
  await page.evaluate(title => window.showReader(title), title);
  await marks.getByText(/^还没有阅读记录/).waitFor();
  await notes.getByText(/^还没有高亮或笔记/).waitFor();
  await page.locator('[data-article-bookmark][aria-pressed="true"]').waitFor();
  await page.locator('[data-reader-library] a[href="/docs/Golang/00-overview/"]').waitFor();

  stage('marks');
  await choose('阅读标记', '未标记', '稍后读');
  await marks.getByText(title, {exact: true}).waitFor();
  await choose('阅读标记', '稍后读', '未标记');
  await marks.getByText(/^还没有阅读记录/).waitFor();
  await choose('阅读标记', '未标记', status);
  await marks.getByText(title, {exact: true}).waitFor();
  await choose('筛选阅读标记', '全部状态', '稍后读');
  await marks.getByText('该档次还没有阅读标记。').waitFor();
  await choose('筛选阅读标记', '稍后读', status);
  await marks.locator('a[href="/docs/Golang/00-overview/"]').getByText(title, {exact: true}).waitFor();

  stage('highlight');
  await page.locator('article p').first().selectText();
  await page.locator('[data-selection-tools][data-open] [data-selection-action="highlight"]').click();
  const painted = page.locator('article [data-annotation-type="highlight"]');
  await painted.waitFor();
  await notes.getByText('高亮示例文本', {exact: true}).waitFor();
  stage('note');
  await page.locator('article p').last().selectText();
  await page.locator('[data-selection-tools][data-open] [data-selection-action="note"]').click();
  await notes.getByRole('textbox', {name: '笔记内容'}).fill(note);
  await button('保存笔记').click();
  await notes.getByText(note, {exact: true}).waitFor();
  await page.locator('article [data-annotation-note="' + note + '"]').waitFor();

  stage('filter');
  await notes.getByRole('radio', {name: '高亮', exact: true}).click();
  await page.locator('[data-annotation-filter="highlight"][aria-busy="false"]').waitFor();
  await button('删除这条高亮').click();
  await notes.getByText('还没有高亮。').waitFor();
  await painted.waitFor({state: 'detached'});
  await notes.getByRole('radio', {name: '笔记', exact: true}).click();
  await page.locator('[data-annotation-filter="note"]').getByText(note, {exact: true}).waitFor();
  if (await notes.locator('[data-annotation-item]').count() !== 1 ||
      await page.locator('article [data-reader-annotation]').count() !== 1) throw Error('ANNOTATION_ISOLATION_FAILED');
  await page.evaluate(() => window.showReader(null));
  await marks.waitFor({state: 'detached'});
  await page.locator('article [data-reader-annotation]').waitFor({state: 'detached'});
  if (await page.evaluate(() => window.fixture.signal.aborted)) throw Error('STALE_SESSION');
}
