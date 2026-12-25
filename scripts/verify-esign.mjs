/**
 * Headless verification for e-sign signature validation and PDF summary.
 * Run from repo root: node scripts/verify-esign.mjs
 * Serves index.html locally and mocks intake POST.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

function contentType(p) {
  if (p.endsWith('.html')) return 'text/html';
  if (p.endsWith('.js')) return 'application/javascript';
  if (p.endsWith('.css')) return 'text/css';
  if (p.endsWith('.pdf')) return 'application/pdf';
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function startServer() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      let path = decodeURIComponent(url.pathname);
      if (path === '/') path = '/index.html';
      const file = join(root, path.replace(/^\//, ''));
      try {
        const body = readFileSync(file);
        res.writeHead(200, { 'Content-Type': contentType(file) });
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const server = await startServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/index.html?test=1`;

  const browser = await chromium.launch();
  const page = await browser.newPage();

  let intakeHit = 0;
  await page.route('**/cgs-intake.cory-3b3.workers.dev**', async (route) => {
    intakeHit++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, stored: true, id: 'test-mock' }),
    });
  });

  const fail = (msg) => {
    throw new Error(msg);
  };

  await page.goto(base, { waitUntil: 'networkidle' });

  await page.evaluate(() => {
    const el = document.querySelector('input[name="package"][value="A"]');
    if (el) {
      el.checked = true;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });

  await page.locator('#sign_name').fill('TEST Verifier');
  await page.locator('#sign_agree').check();

  // Empty canvas submit blocked
  await page.locator('#sign-submit').click();
  await page.waitForTimeout(300);
  const sigErrVisible = await page.locator('#sig-error').isVisible();
  if (!sigErrVisible) fail('Expected #sig-error visible after submit with empty canvas');
  const status1 = await page.locator('#status').textContent();
  if (!status1?.includes('signature')) fail('Expected status message about signature');

  const canvas = page.locator('#sig-canvas');
  async function strokeOnPad(x1, y1, x2, y2) {
    const box = await canvas.boundingBox();
    if (!box) fail('No canvas box');
    await page.mouse.move(box.x + x1, box.y + y1);
    await page.mouse.down();
    await page.mouse.move(box.x + x2, box.y + y2, { steps: 12 });
    await page.mouse.up();
  }

  // Draw stroke
  await strokeOnPad(40, 80, 200, 90);
  await page.waitForTimeout(200);
  if (await page.locator('#sig-error').isVisible()) fail('sig-error should hide after drawing');

  // Clear and submit still blocked
  await page.locator('#sig-clear').click();
  await page.waitForTimeout(100);
  await page.locator('#sign-submit').click();
  await page.waitForTimeout(300);
  if (!(await page.locator('#sig-error').isVisible())) fail('Expected sig-error after clear + submit');

  // Draw again and sign
  await strokeOnPad(50, 70, 220, 100);
  const canvasInk = await page.evaluate(() => {
    const c = document.getElementById('sig-canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 12) n++;
    return n;
  });
  if (canvasInk < 50) fail(`Expected ink on canvas before submit, got ${canvasInk}`);

  await page.locator('#sign-submit').click();
  await page.waitForFunction(
    () => window.__signedPdfBytes && window.__signedPdfBytes.byteLength > 1000,
    { timeout: 90000 },
  );
  const pdfChecks = await page.evaluate(async () => {
    const bytes = window.__signedPdfBytes;
    const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
  const pageCount = pdf.numPages;
    const p4 = await pdf.getPage(4);
    const ops = await p4.getOperatorList();
    const hasSigImage = ops.fnArray.includes(pdfjsLib.OPS.paintImageXObject);
    const vp = p4.getViewport({ scale: 0.5 });
    const canvas = document.createElement('canvas');
    canvas.width = vp.width;
    canvas.height = vp.height;
    const ctx = canvas.getContext('2d');
    await p4.render({ canvasContext: ctx, viewport: vp }).promise;
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let sigDark = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) sigDark++;
    }
    const last = await pdf.getPage(pageCount);
    const tc = await last.getTextContent();
    const summaryText = tc.items.map((it) => it.str).join('\n');
    return { pageCount, hasSigImage, sigDark, summaryText };
  });
  if (pdfChecks.pageCount < 5) fail(`Expected at least 5 pages, got ${pdfChecks.pageCount}`);
  if (!pdfChecks.hasSigImage) fail('Page 4 should embed a signature PNG');
  if (pdfChecks.sigDark < 80) fail(`Page 4 signature render too empty: ${pdfChecks.sigDark} dark pixels`);
  const summaryText = pdfChecks.summaryText;
  if (/Agreement:\s*in progress/i.test(summaryText)) {
    fail(`Page 5 still has in-progress agreement: ${summaryText.slice(0, 400)}`);
  }
  if (!/Agreement:\s*signed/i.test(summaryText)) {
    fail(`Page 5 missing signed agreement line: ${summaryText.slice(0, 400)}`);
  }

  console.log('OK: empty canvas blocked, clear blocked, signed PDF has ink, summary signed.');
  console.log(`Intake mock calls: ${intakeHit}`);

  await browser.close();
  server.close();
}

main().catch((e) => {
  console.error('VERIFY FAILED:', e.message);
  process.exit(1);
});