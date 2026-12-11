// 빌드: node tools/build.mjs [--mac]
//  docs/      → GitHub Pages(아이패드·휴대폰용 웹앱)에 그대로 올리는 폴더
//  release/   → GitHub Releases에 올릴 update.json + ui-<버전>.json (맥 앱 자동 업데이트용)
//  dist/      → 맥 앱 (--mac 일 때)
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = path.join(root, 'src');
const cfg = fs.readFileSync(path.join(src, 'js/config.js'), 'utf8');
const version = cfg.match(/version:\s*'([^']+)'/)[1];
const SHELL_VERSION = '1.0.0'; // electron/main.js 를 바꿨을 때만 올림 (앱 재설치 필요)

function copyDir(from, to, skip = () => false) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name), b = path.join(to, name);
    if (skip(a)) continue;
    if (fs.statSync(a).isDirectory()) copyDir(a, b, skip);
    else fs.copyFileSync(a, b);
  }
}
const skipMac = p => p.endsWith(path.join('icons', 'mac'));
const rm = p => fs.rmSync(p, { recursive: true, force: true });

// PDF 엔진(pdf.js)은 저장소에 넣지 않고 npm install 로 받은 것을 src/lib/pdfjs 에 채워 넣음
const pdfjsSrc = path.join(root, 'node_modules', 'pdfjs-dist');
const pdfjsDst = path.join(src, 'lib', 'pdfjs');
if (!fs.existsSync(pdfjsSrc)) { console.error('먼저 npm install 을 실행해 주세요'); process.exit(1); }
rm(pdfjsDst);
fs.mkdirSync(pdfjsDst, { recursive: true });
for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) fs.copyFileSync(path.join(pdfjsSrc, 'legacy', 'build', f), path.join(pdfjsDst, f));
copyDir(path.join(pdfjsSrc, 'cmaps'), path.join(pdfjsDst, 'cmaps'));
copyDir(path.join(pdfjsSrc, 'standard_fonts'), path.join(pdfjsDst, 'standard_fonts'));

// 1) 웹앱
const docs = path.join(root, 'docs');
rm(docs);
copyDir(src, docs, skipMac);
const sw = path.join(docs, 'sw.js');
fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace('__BUILD__', version + '-' + Date.now().toString(36)));
fs.writeFileSync(path.join(docs, '.nojekyll'), '');
console.log('docs/ 완료', version);

// 2) 업데이트 묶음
const rel = path.join(root, 'release');
rm(rel);
fs.mkdirSync(rel, { recursive: true });
const files = {};
(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (skipMac(p)) continue;
    if (fs.statSync(p).isDirectory()) walk(p);
    else files[path.relative(src, p).split(path.sep).join('/')] = fs.readFileSync(p).toString('base64');
  }
})(src);
fs.writeFileSync(path.join(rel, `ui-${version}.json`), JSON.stringify({ version, files }));
fs.writeFileSync(path.join(rel, 'update.json'), JSON.stringify({ version, bundle: `ui-${version}.json`, minShell: SHELL_VERSION }, null, 2));
console.log('release/ 완료');

// 3) 맥 앱
if (process.argv.includes('--mac')) {
  const stage = path.join(root, 'build', 'app');
  rm(path.join(root, 'build'));
  fs.mkdirSync(stage, { recursive: true });
  for (const f of ['main.js', 'preload.js', 'google-desktop.json', 'update-config.json']) fs.copyFileSync(path.join(root, 'electron', f), path.join(stage, f));
  copyDir(src, path.join(stage, 'ui'), skipMac);
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'readnote', productName: '리드노트', version: SHELL_VERSION, main: 'main.js' }, null, 2));
  const { packager } = await import('@electron/packager');
  const out = path.join(root, 'dist');
  rm(out);
  const [appPath] = await packager({
    dir: stage, out, name: 'ReadNote', executableName: 'ReadNote', platform: 'darwin', arch: 'arm64',
    electronVersion: '33.2.1', icon: path.join(root, 'electron', 'icon.icns'), asar: true, overwrite: true,
    appBundleId: 'io.github.sunaejager.readnote', appCategoryType: 'public.app-category.books', appVersion: SHELL_VERSION,
    extendInfo: {
      CFBundleDisplayName: '리드노트',
      CFBundleDocumentTypes: [{ CFBundleTypeName: 'PDF', CFBundleTypeRole: 'Viewer', LSHandlerRank: 'Alternate', LSItemContentTypes: ['com.adobe.pdf'] }],
    },
  });
  // 이름을 한글 앱 이름으로
  const appDir = path.join(appPath, 'ReadNote.app');
  const ko = path.join(appPath, '리드노트.app');
  fs.renameSync(appDir, ko);
  try {
    execSync(`rcodesign sign "${ko}"`, { stdio: 'inherit' });
  } catch { console.warn('rcodesign 서명 생략'); }
  execSync(`cd "${appPath}" && zip -qry -X "${path.join(out, `리드노트-mac-${SHELL_VERSION}.zip`)}" "리드노트.app"`);
  console.log('dist/ 완료');
}
