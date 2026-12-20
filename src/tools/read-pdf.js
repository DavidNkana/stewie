const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fetchPublicBuffer } = require('./fetch-url');

const MAX_PDF_BYTES = 12 * 1024 * 1024;

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: options.timeoutMs || 30000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${command} failed: ${(stderr || error.message).toString().slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

/**
 * Downloads a public PDF or reads a local PDF only from the configured upload directory.
 * Arbitrary local filesystem paths are never accepted from model/user input.
 */
async function readPdf(source, options = {}) {
  const maxChars = options.maxChars || 12000;
  const value = String(source || '').trim();
  if (!value) throw new Error('no pdf source given');

  let tempFile = null;
  let filePath = '';
  let sourceLabel = '';

  if (/^https?:\/\//i.test(value)) {
    const downloaded = await fetchPublicBuffer(value, {
      timeoutMs: options.timeoutMs || 60000,
      maxBytes: MAX_PDF_BYTES,
      maxRedirects: 3
    });
    if (!downloaded.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('download is not a PDF');
    tempFile = path.join(os.tmpdir(), `stewie-${process.pid}-${Date.now()}.pdf`);
    fs.writeFileSync(tempFile, downloaded.buffer, { mode: 0o600 });
    filePath = tempFile;
    sourceLabel = downloaded.url;
  } else {
    const allowedDir = options.allowedLocalDir;
    if (!allowedDir) throw new Error('local PDF paths are disabled; use a public https URL or a configured upload');
    const root = fs.realpathSync(path.resolve(allowedDir));
    const requestedPath = path.isAbsolute(value) ? value : path.resolve(root, value);
    const candidate = fs.realpathSync(requestedPath);
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      throw new Error('local PDF must be inside the configured upload directory');
    }
    filePath = candidate;
    sourceLabel = '[approved local attachment]';
    if (!fs.statSync(filePath).isFile()) throw new Error('local PDF source is not a regular file');
    if (fs.statSync(filePath).size > MAX_PDF_BYTES) throw new Error('pdf too large');
    const header = Buffer.alloc(5);
    const fd = fs.openSync(filePath, 'r');
    try { fs.readSync(fd, header, 0, 5, 0); } finally { fs.closeSync(fd); }
    if (!header.equals(Buffer.from('%PDF-'))) throw new Error('local file is not a PDF');
  }

  try {
    const info = await run('pdfinfo', [filePath]).catch(() => '');
    const pages = (String(info).match(/Pages:\s+(\d+)/) || [])[1] || null;
    const text = await run('pdftotext', ['-layout', filePath, '-']);
    const cleaned = String(text).replace(/\n{3,}/g, '\n\n').trim();
    return {
      source: sourceLabel,
      pages: pages ? Number(pages) : null,
      truncated: cleaned.length > maxChars,
      text: cleaned.slice(0, maxChars)
    };
  } finally {
    if (tempFile) {
      try {
        fs.rmSync(tempFile, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

module.exports = { readPdf, MAX_PDF_BYTES };
