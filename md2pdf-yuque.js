#!/usr/bin/env node
/**
 * md2pdf-yuque.js (Puppeteer v24+ compatible)
 * Fix for "HTML images OK but PDF images missing":
 * - Write HTML to a local file and open with page.goto(file://...)
 * - Avoid page.setContent (about:blank origin) causing file:// resources blocked during PDF print.
 */

const fs = require("fs/promises");
const fssync = require("fs");
const path = require("path");
const os = require("os");
const fg = require("fast-glob");
const minimist = require("minimist");
const { pathToFileURL } = require("url");

const MarkdownIt = require("markdown-it");
const hljs = require("highlight.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

async function readOptionalFile(filePath) {
  if (!filePath) return "";
  const abs = path.resolve(filePath);
  return await fs.readFile(abs, "utf-8");
}

function absolutizeLocalUrl(url, mdDir) {
  if (!url) return url;
  let u = url.trim();
  if (/^(https?:|data:|mailto:|file:|#)/i.test(u)) return u;
  u = u.replace(/\\/g, "/");

  const m = u.match(/^([^?#]+)([?#].*)?$/);
  const pathname = m ? m[1] : u;
  const suffix = m && m[2] ? m[2] : "";

  let absPath;
  if (pathname.startsWith("/")) {
    const driveRoot = path.parse(mdDir).root;
    absPath = path.join(driveRoot, pathname);
  } else {
    absPath = path.resolve(mdDir, pathname);
  }

  return pathToFileURL(absPath).toString() + suffix;
}

function rewriteHtmlImageUrls(html, mdDir) {
  html = html.replace(
    /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*?>/gi,
    (full, q1, q2, q3) => {
      const src = q1 || q2 || q3 || "";
      const newSrc = absolutizeLocalUrl(src, mdDir);
      return full.replace(src, newSrc);
    }
  );

  html = html.replace(
    /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (full, s1, s2) => {
      const srcset = (s1 || s2 || "").trim();
      if (!srcset) return full;

      const parts = srcset
        .split(",")
        .map(p => p.trim())
        .filter(Boolean);

      const rewritten = parts
        .map(item => {
          const seg = item.split(/\s+/);
          const u = seg[0];
          const rest = seg.slice(1).join(" ");
          const nu = absolutizeLocalUrl(u, mdDir);
          return rest ? `${nu} ${rest}` : nu;
        })
        .join(", ");

      return `srcset="${rewritten}"`;
    }
  );

  return html;
}

function createMarkdownRenderer() {
  return new MarkdownIt({
    html: true,
    linkify: true,
    typographer: true,
    highlight: (str, lang) => {
      try {
        if (lang && hljs.getLanguage(lang)) {
          const out = hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
          return `<pre class="hljs"><code>${out}</code></pre>`;
        }
      } catch {}
      return `<pre class="hljs"><code>${escapeHtml(str)}</code></pre>`;
    }
  });
}

function buildHtml({ title, baseUrl, bodyHtml, extraCss }) {
  // Important: baseUrl should be file://.../dir/ so relative links can still resolve.
  const baseTag = `<base href="${baseUrl}">`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  ${baseTag}
  <title>${escapeHtml(title)}</title>

  <style>
    body{
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",Arial,sans-serif;
      margin:0; padding:24px; color:#111; background:#fff;
      line-height:1.7; font-size:14px;
    }
    img{ max-width:100%; height:auto; }
  </style>

  <style>${extraCss || ""}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

function toPdfPath(inRoot, outRoot, mdFile) {
  const rel = path.relative(inRoot, mdFile);
  const pdfRel = rel.replace(/\.(md|markdown)$/i, ".pdf");
  return path.join(outRoot, pdfRel);
}

async function waitForImagesAndFonts(page) {
  // Wait images loaded/errored
  await page.evaluate(async () => {
    const imgs = Array.from(document.images || []);
    await Promise.all(
      imgs.map(img =>
        img.complete
          ? Promise.resolve()
          : new Promise(res => {
              img.addEventListener("load", res, { once: true });
              img.addEventListener("error", res, { once: true });
            })
      )
    );
  });

  // Wait fonts settled
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch {}
    }
  });
}

/**
 * Write HTML to a local file and return its file:// URL.
 * This avoids about:blank origin issues when printing PDF with local images.
 */
async function writeHtmlForPage(html, preferredPath) {
  const dir = path.dirname(preferredPath);
  await ensureDir(dir);
  await fs.writeFile(preferredPath, html, "utf-8");
  return pathToFileURL(preferredPath).toString();
}

async function convertAll({
  inDir,
  outDir,
  cssFile,
  format = "A4",
  marginMm = 14,
  concurrency = 2,
  keepHtml = false,
  skipExisting = false,
  chromeExecutable = ""
}) {
  inDir = path.resolve(inDir);
  outDir = path.resolve(outDir);

  const patterns = [
    "**/*.md",
    "**/*.markdown",
    "!**/node_modules/**",
    "!**/.git/**",
    "!**/dist/**",
    "!**/build/**"
  ];

  const mdFiles = await fg(patterns, { cwd: inDir, absolute: true, onlyFiles: true });
  console.log(`Found ${mdFiles.length} markdown file(s).`);

  const extraCss = await readOptionalFile(cssFile);
  const md = createMarkdownRenderer();

  const puppeteer = require("puppeteer");

  const browser = await puppeteer.launch({
    headless: "new",
    executablePath: chromeExecutable || undefined,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--allow-file-access-from-files",
      "--disable-web-security"
    ]
  });

  let idx = 0, ok = 0, fail = 0, skipped = 0;

  async function worker() {
    while (true) {
      const my = idx++;
      if (my >= mdFiles.length) break;

      const mdFile = mdFiles[my];
      const pdfOut = toPdfPath(inDir, outDir, mdFile);

      if (skipExisting && fssync.existsSync(pdfOut)) {
        skipped++;
        continue;
      }

      await ensureDir(path.dirname(pdfOut));

      const mdDir = path.dirname(mdFile);
      const baseUrl = pathToFileURL(mdDir + path.sep).toString(); // trailing /

      try {
        const content = await fs.readFile(mdFile, "utf-8");

        let bodyHtml = md.render(content);
        bodyHtml = rewriteHtmlImageUrls(bodyHtml, mdDir);

        const fullHtml = buildHtml({
          title: path.basename(mdFile),
          baseUrl,
          bodyHtml,
          extraCss
        });

        // Where to write the HTML that puppeteer will open:
        // - If keepHtml: next to the PDF (easy to inspect)
        // - Else: write to a temp file under OS temp
        let htmlPath;
        if (keepHtml) {
          htmlPath = pdfOut.replace(/\.pdf$/i, ".html");
        } else {
          const safeName = path.basename(mdFile).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
          htmlPath = path.join(os.tmpdir(), `md2pdf_${Date.now()}_${my}_${safeName}.html`);
        }

        const htmlFileUrl = await writeHtmlForPage(fullHtml, htmlPath);

        const page = await browser.newPage();
        await page.setBypassCSP(true);

        // ✅ Key: open as file:// page, not setContent
        await page.goto(htmlFileUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

        // Wait local images & fonts deterministically
        await waitForImagesAndFonts(page);

        // settle
        await sleep(120);

        await page.pdf({
          path: pdfOut,
          format,
          printBackground: true,
          preferCSSPageSize: true,
          margin: {
            top: `${marginMm}mm`,
            right: `${marginMm}mm`,
            bottom: `${marginMm}mm`,
            left: `${marginMm}mm`
          }
        });

        await page.close();

        // If not keeping html, cleanup temp file
        if (!keepHtml) {
          try { await fs.unlink(htmlPath); } catch {}
        }

        ok++;
        console.log(`[OK] ${path.relative(inDir, mdFile)} -> ${path.relative(outDir, pdfOut)}`);
      } catch (e) {
        fail++;
        console.error(`[FAIL] ${mdFile}\n  ${e.stack || e.message}\n`);
      }
    }
  }

  const poolSize = Math.max(1, Number(concurrency) || 1);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));

  await browser.close();
  console.log(`Done. success=${ok}, failed=${fail}, skipped=${skipped}`);
  console.log(`Output: ${outDir}`);
}

async function main() {
  const args = minimist(process.argv.slice(2));
  const inDir = args.in || args.i;
  const outDir = args.out || args.o;

  if (!inDir || !outDir) {
    console.log(`Usage:
  node md2pdf-yuque.js --in <inputDir> --out <outputDir> [--css print.css] [--format A4] [--margin 14] [--concurrency 2] [--keep-html] [--skip-existing] [--chrome "C:\\\\Path\\\\to\\\\chrome.exe"]

Example:
  node md2pdf-yuque.js --in "D:\\download" --out "D:\\pdf" --css "./print.css" --concurrency 4 --keep-html
`);
    process.exit(1);
  }

  await convertAll({
    inDir,
    outDir,
    cssFile: args.css || "",
    format: args.format || "A4",
    marginMm: Number(args.margin ?? 14),
    concurrency: Number(args.concurrency ?? 2),
    keepHtml: Boolean(args["keep-html"] ?? false),
    skipExisting: Boolean(args["skip-existing"] ?? false),
    chromeExecutable: args.chrome || ""
  });
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
