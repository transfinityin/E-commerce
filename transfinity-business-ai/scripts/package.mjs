// Builds the distributable source ZIP:  npm run package  →  release/transfinity-business-ai-<version>.zip
// Pure Node (no zip binary needed, works on Windows). Contains source, migrations, prompts,
// tests and docs — never node_modules, build output, .env, uploaded documents or backups.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const TOP = 'transfinity-business-ai';

const EXCLUDE_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'out', 'release', 'storage', '.test-storage', 'backups', 'coverage', 'test-results', 'playwright-report', 'test-artifacts', '.turbo', '.cache']);
const EXCLUDE_FILES = [/^\.env$/, /^\.env\.local$/, /\.log$/, /\.tsbuildinfo$/, /^\.DS_Store$/, /^Thumbs\.db$/, /^next-env\.d\.ts$/];

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (!EXCLUDE_DIRS.has(name)) walk(full, out);
    } else if (st.isFile() && !EXCLUDE_FILES.some((re) => re.test(name))) out.push(full);
  }
  return out;
}

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const files = walk(root);
const chunks = [];
const central = [];
let offset = 0;
const manifest = [];
for (const file of files) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  const name = Buffer.from(`${TOP}/${rel}`, 'utf8');
  const data = readFileSync(file);
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const crc = crc32(data);
  const { time, date } = dosTime(statSync(file).mtime);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(useDeflate ? 8 : 0, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  chunks.push(local, name, body);
  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(20, 4);
  cen.writeUInt16LE(20, 6);
  cen.writeUInt16LE(0x0800, 8);
  cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
  cen.writeUInt16LE(time, 12);
  cen.writeUInt16LE(date, 14);
  cen.writeUInt32LE(crc, 16);
  cen.writeUInt32LE(body.length, 20);
  cen.writeUInt32LE(data.length, 24);
  cen.writeUInt16LE(name.length, 28);
  cen.writeUInt32LE(0, 30); // extra, comment
  cen.writeUInt16LE(0, 34);
  cen.writeUInt16LE(0, 36);
  cen.writeUInt32LE(0, 38);
  cen.writeUInt32LE(offset, 42);
  central.push(cen, name);
  offset += local.length + name.length + body.length;
  manifest.push(rel);
}
if (files.length > 65000) throw new Error('Too many files for a plain ZIP archive');
const centralBuf = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...chunks, centralBuf, end]);

const outDir = path.join(root, 'release');
mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `transfinity-business-ai-${pkg.version}.zip`);
writeFileSync(outFile, zip);
const sha = createHash('sha256').update(zip).digest('hex');
writeFileSync(`${outFile}.sha256`, `${sha}  ${path.basename(outFile)}\n`);
console.log(`${path.relative(root, outFile)}  ${files.length} files  ${(zip.length / 1024 / 1024).toFixed(2)} MB`);
console.log(`sha256 ${sha}`);
