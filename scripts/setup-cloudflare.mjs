// Install the reviewed dependency graph in a clean checkout. Derive the
// transition subset from the same lock, without changing either tracked file.
import assert from 'node:assert/strict';
import {lstat,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {root,runNpm,themeRelease} from './theme-package.mjs';

const retired = /^(?:convex(?:-helpers|-test)?|@convex-dev\/[^/]+)$/;
export function releasePackages(pkg,lock) {
  const clean=structuredClone({pkg,lock});
  for(const section of ['dependencies','devDependencies']) {
    const dependencies=clean.pkg[section];
    assert.deepEqual(dependencies,clean.lock.packages[''][section],'Release dependency pins differ from the lock');
    for(const key of Object.keys(dependencies)) if(retired.test(key)) {
      delete dependencies[key];
      delete clean.lock.packages[''][section][key];
    }
  }
  for(const name of Object.keys(clean.lock.packages))
    if(/(?:^|\/)node_modules\/(?:convex(?:-helpers|-test)?|@convex-dev)(?:\/|$)/.test(name))
      delete clean.lock.packages[name];
  delete clean.pkg.scripts;
  return clean;
}

async function exists(file) {
  try { await lstat(file); return true; } catch(error) { if(error.code==='ENOENT') return false; throw error; }
}
export async function assertReleaseInstall(directory) {
  const dependencies=join(directory,'node_modules');
  const lock=JSON.parse(await readFile(join(dependencies,'.package-lock.json'),'utf8'));
  const packages=Object.keys(lock.packages);
  assert.ok(packages.includes('node_modules/wrangler') && packages.includes('node_modules/astro')
    && !packages.some(key=>retired.test(key.split('node_modules/').at(-1))),
    'Expected an isolated Cloudflare installation');
  for(const file of ['convex','convex-test','convex-helpers','@convex-dev','.bin/convex'])
    assert.ok(!await exists(join(dependencies,file)),'Unexpected legacy dependency in the isolated installation');
}

async function install() {
  await themeRelease();
  const target=join(root,'node_modules');
  assert.ok(!await exists(target),'Use a fresh checkout for the Cloudflare build');
  const [pkg,lock]=await Promise.all(['package.json','package-lock.json'].map(name=>readFile(join(root,name),'utf8').then(JSON.parse)));
  const subset=releasePackages(pkg,lock);
  const generated=join(root,'.generated');
  await mkdir(generated,{recursive:true});
  const dir=await mkdtemp(join(generated,'install-'));
  try {
    await writeFile(join(dir,'package.json'),JSON.stringify(subset.pkg));
    await writeFile(join(dir,'package-lock.json'),JSON.stringify(subset.lock));
    await runNpm(['ci','--include=dev','--prefer-offline','--no-audit','--no-fund'],dir);
    await assertReleaseInstall(dir);
    await rename(join(dir,'node_modules'),target);
  } finally { await rm(dir,{recursive:true,force:true}); }
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))
  await install();
