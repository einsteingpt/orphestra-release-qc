#!/usr/bin/env node
/**
 * Orphestra Release QC GitHub Action (zero-dependency, zero-upload).
 * Inspects local WAV, FLAC, MP3, MP4, and MOV headers in CI and writes a
 * Markdown summary table to GITHUB_STEP_SUMMARY.
 */
import fs from 'node:fs';
import path from 'node:path';

const EXTS = new Set(['.wav', '.wave', '.flac', '.mp3', '.mp4', '.mov', '.m4a']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__']);

function walk(target) {
  const out = [];
  if (!fs.existsSync(target)) return out;
  const st = fs.statSync(target);
  if (st.isFile()) return EXTS.has(path.extname(target).toLowerCase()) ? [target] : [];
  for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(target, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile() && EXTS.has(path.extname(ent.name).toLowerCase())) out.push(full);
  }
  return out.sort();
}

function readHead(filePath, maxBytes = 65536) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return { buf, size: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function escapeMd(val) {
  return String(val == null ? '' : val)
    .replace(/\\/g, '/')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(/[\r\n]+/g, ' ');
}

function inspectWav(buf, size, minBits, minRate) {
  const container = buf.length >= 4 ? buf.toString('ascii', 0, 4) : '';
  const isRiffOrRf64 = container === 'RIFF' || container === 'RF64';
  if (buf.length < 44 || !isRiffOrRf64 || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, spec: 'invalid RIFF/WAVE', note: 'Header does not match canonical WAV/RF64' };
  }
  let pos = 12;
  let fmt = null;
  let dataSize = 0n;
  let ds64DataSize = null;
  const ds64ChunkSizes = new Map();
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    let chunkSize = BigInt(sz);
    if (container === 'RF64' && id === 'ds64' && sz >= 28 && pos + 36 <= buf.length) {
      ds64DataSize = buf.readBigUInt64LE(pos + 16);
      const tableLen = buf.readUInt32LE(pos + 32);
      const entryStart = pos + 36;
      const entryEnd = Math.min(buf.length, pos + 8 + sz);
      for (let i = 0; i < tableLen; i += 1) {
        const off = entryStart + i * 12;
        if (off + 12 > entryEnd) break;
        const entryId = buf.toString('ascii', off, off + 4);
        ds64ChunkSizes.set(entryId, buf.readBigUInt64LE(off + 4));
      }
    } else if (container === 'RF64' && sz === 0xffffffff) {
      if (id === 'data' && ds64DataSize !== null) {
        chunkSize = ds64DataSize;
      } else if (ds64ChunkSizes.has(id)) {
        chunkSize = ds64ChunkSizes.get(id);
      } else {
        break;
      }
    }

    if (id === 'fmt ' && pos + 24 <= buf.length) {
      const formatTag = buf.readUInt16LE(pos + 8);
      const containerBits = buf.readUInt16LE(pos + 22);
      const cbSize = formatTag === 0xfffe && sz >= 40 && pos + 48 <= buf.length ? buf.readUInt16LE(pos + 24) : 0;
      const rawValid = cbSize >= 22 ? buf.readUInt16LE(pos + 26) : 0;
      const validBits = rawValid > 0 && rawValid <= containerBits ? rawValid : 0;
      const bitsPerSample = validBits > 0 ? validBits : containerBits;
      fmt = {
        formatTag,
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bitsPerSample,
      };
    } else if (id === 'data') {
      dataSize = chunkSize;
    }

    const pad = chunkSize % 2n;
    const nextPos = BigInt(pos) + 8n + chunkSize + pad;
    if (nextPos > BigInt(buf.length)) break;
    pos = Number(nextPos);
  }
  if (!fmt) return { ok: false, spec: 'missing fmt chunk', note: 'WAV fmt header unreadable in first 64KB' };
  const warnings = [];
  if (fmt.bitsPerSample < minBits) warnings.push(`bit depth ${fmt.bitsPerSample} < ${minBits}`);
  if (fmt.sampleRate < minRate) warnings.push(`sample rate ${fmt.sampleRate}Hz < ${minRate}Hz`);
  if (fmt.formatTag !== 1 && fmt.formatTag !== 3 && fmt.formatTag !== 0xfffe) warnings.push(`non-PCM tag ${fmt.formatTag}`);
  if (container === 'RIFF' && dataSize === 0n && size <= 65536) warnings.push('empty data chunk');
  const tagLabel = container === 'RF64' ? ' RF64' : '';
  const spec = `${fmt.bitsPerSample}-bit / ${(fmt.sampleRate / 1000).toFixed(1)}kHz / ${fmt.channels}ch${tagLabel}`;
  return { ok: warnings.length === 0, spec, note: warnings.join('; ') || 'Header OK' };
}

function inspectFlac(buf, minRate) {
  if (buf.length < 42 || buf.toString('ascii', 0, 4) !== 'fLaC') {
    return { ok: false, spec: 'invalid FLAC', note: 'Missing fLaC magic bytes' };
  }
  const b18 = buf.readUIntBE(18, 3);
  const sampleRate = b18 >> 4;
  const channels = ((buf[20] >> 1) & 0x07) + 1;
  const bps = (((buf[20] & 0x01) << 4) | (buf[21] >> 4)) + 1;
  const warnings = [];
  if (sampleRate < minRate) warnings.push(`sample rate ${sampleRate}Hz < ${minRate}Hz`);
  return { ok: warnings.length === 0, spec: `${bps}-bit / ${(sampleRate / 1000).toFixed(1)}kHz / ${channels}ch FLAC`, note: warnings.join('; ') || 'STREAMINFO OK' };
}

function inspectMp3(buf) {
  const hasId3 = buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3';
  const hasSync = buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  return hasId3 || hasSync
    ? { ok: true, spec: hasId3 ? 'MP3 (ID3v2)' : 'MP3 (raw frame)', note: 'Header OK' }
    : { ok: false, spec: 'invalid MP3', note: 'Neither ID3v2 nor MPEG sync found' };
}

function inspectIsoBmff(buf) {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') {
    return { ok: false, spec: 'invalid MP4/MOV', note: 'Missing ftyp box' };
  }
  const brand = buf.toString('ascii', 8, 12).trim();
  return { ok: true, spec: `ISO BMFF (${brand})`, note: 'ftyp OK' };
}

const targetPath = path.resolve(process.env.INPUT_PATH || process.argv[2] || '.');
const rawMinBits = Number(process.env.INPUT_MIN_WAV_BITS);
const rawMinRate = Number(process.env.INPUT_MIN_SAMPLE_RATE);
const minBits = Number.isFinite(rawMinBits) && rawMinBits > 0 ? rawMinBits : 16;
const minRate = Number.isFinite(rawMinRate) && rawMinRate > 0 ? rawMinRate : 44100;
const failOnWarn = String(process.env.INPUT_FAIL_ON_WARNING || 'false').toLowerCase() === 'true';

const files = walk(targetPath);
const rows = [];
let flagged = 0;

for (const f of files) {
  const ext = path.extname(f).toLowerCase();
  let res;
  try {
    const { buf, size } = readHead(f);
    if (ext === '.wav' || ext === '.wave') res = inspectWav(buf, size, minBits, minRate);
    else if (ext === '.flac') res = inspectFlac(buf, minRate);
    else if (ext === '.mp3') res = inspectMp3(buf);
    else res = inspectIsoBmff(buf);
  } catch (err) {
    res = { ok: false, spec: 'unreadable', note: String((err && err.message) || 'I/O read error').slice(0, 80) };
  }
  if (!res.ok) flagged += 1;
  rows.push({ file: path.relative(process.cwd(), f) || path.basename(f), status: res.ok ? 'PASS' : 'WARN', spec: res.spec, note: res.note });
}

const lines = [
  '### Orphestra Release QC (Zero-Upload)',
  '',
  `Scanned **${files.length}** file(s) — **${flagged}** flagged.`,
  '',
  '| File | Status | Format | Notes |',
  '|---|---|---|---|',
  ...rows.map((r) => `| \`${escapeMd(r.file)}\` | ${r.status} | ${escapeMd(r.spec)} | ${escapeMd(r.note)} |`),
  '',
  'Full LUFS, spectral fake-MP3 shelf & C2PA checks: https://orphestra.io/tools/lossless-wav-checker?utm_source=github_action',
];
const md = lines.join('\n') + '\n';
console.log(md);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `checked_count=${files.length}\nflagged_count=${flagged}\n`);
}
if (failOnWarn && flagged > 0) {
  process.exit(1);
}
