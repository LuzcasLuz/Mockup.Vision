// The source download must never collect the working directory or Git history.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { encodeZip } from './zip.mjs';

const { files, examples, githubOnly = [] } = JSON.parse(fs.readFileSync('scripts/release-files.json', 'utf8'));
const approved = new Set(files);
if (approved.size !== files.length || files.some(name =>
  !/^[\w./-]+$/.test(name) || name.split('/').some(part =>
    !part || part === '.' || part === '..' || /^(?:private|output|node_modules|dist|target|\.git|\.vercel|\.env.*|\.npmrc|\.playwright-cli)$/i.test(part)
  ) || /\.(?:key|pem|p12|pfx|har|zip|mockup|mckup|local|log)$/i.test(name)
  || (/\.mckp$/i.test(name) && !/^public\/examples\/[\w-]+\.mckp$/.test(name))
)) throw new Error('Unsafe or duplicate release path.');

// Use only in the public checkout, after staging. A ZIP build has no Git metadata.
if (process.argv.includes('--check-git')) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  // Review the illustrated README and installable skill without duplicating them in the editor download.
  const reviewed = new Set([...files, ...githubOnly]);
  const skillFile = /^skills\/(?:build-skill\.mjs|renderer\.mjs|mockup-vision\/(?:[\w-]+\/)*[\w-]+(?:\.(?:md|yaml|mjs|js|wasm|html|txt))?)$/;
  if (reviewed.size !== files.length + githubOnly.length ||
      githubOnly.some(name => name !== 'README.md' && !/^docs\/media\/[\w-]+\.(gif|jpg|mp4)$/.test(name) && !skillFile.test(name)) ||
      tracked.length !== reviewed.size || tracked.some(name => !reviewed.has(name))) {
    throw new Error('The Git index differs from the reviewed release list.');
  }
  for (const name of githubOnly) readEntry(name);
}
const validateTree = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = dir + '/' + entry.name;
    if (entry.isDirectory()) validateTree(name);
    else if (entry.isSymbolicLink() || !approved.has(name)) {
      throw new Error('Review new files in ' + dir + ' before including them in a release.');
    }
  }
};
for (const dir of ['public', 'src', 'crates/mockup-core/src', 'scripts', '.github']) validateTree(dir);

function readEntry(name, from = name) {
  if (path.resolve(from) !== fs.realpathSync(from) || !fs.statSync(from).isFile()) {
    throw new Error('Source packaging requires regular files.');
  }
  // Vercel compacts its configuration in the build workspace. Restore the
  // repository's formatting so the source ZIP matches local and CI builds.
  const data = name === 'vercel.json'
    ? Buffer.from(JSON.stringify(JSON.parse(fs.readFileSync(from, 'utf8')), null, 2) + '\n')
    : fs.readFileSync(from);
  const text = data.toString('latin1');
  if (/(?:AIza[\w-]{33,}|AQ\.[\w-]{24,}|gh[pousr]_[\w]{28,}|github_pat_[\w]{26,}|sk-[\w-]{24,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:npm_|vercel_|vcp_)[\w-]{24,}|xox[baprs]-[\w-]{20,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\/(?:Users|home)\/[\w.-]+\/|[A-Za-z]:\\Users\\[^\\]+\\)/.test(text)) {
    throw new Error('Possible credential or local path. Inspect ' + name);
  }
  if (name.startsWith('public/examples/')) {
    if (createHash('sha256').update(data).digest('hex') !== examples[name] ||
        /"(?:\w*prompt|apiKey)"\s*:/i.test(text)) throw new Error('Review demo privacy and provenance before publishing.');
  }
  return { name, data };
}

const entries = files.map(name => readEntry(name));
if (process.argv.includes('--write')) {
  fs.writeFileSync('dist/source.zip', encodeZip(entries));
  for (const name of ['LICENSE', 'NOTICE']) fs.copyFileSync(name, 'dist/' + name + '.txt');
  console.log('Packaged ' + entries.length + ' reviewed files in dist/source.zip');
}
