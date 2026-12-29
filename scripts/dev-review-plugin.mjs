/**
 * Dev-only Astro integration for local hot-response review & inline Markdown editing
 * on Yifu Guo's personal homepage (ifguo1019.com / euyis1019.github.io).
 * Registered ONLY when `command === 'dev'` in `astro:config:setup` — 0 bytes in production builds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from '@astrojs/markdown-remark';

const ROOT_DIR = process.cwd();
const ABOUT_DIR = path.resolve(ROOT_DIR, 'src/content/about');
const LAYOUT_FILE = path.resolve(ROOT_DIR, 'src/layouts/HomeLayout.astro');
const QUEUE_DIR = path.resolve(ROOT_DIR, '.review-queue');
const DRAFTS_DIR = path.join(QUEUE_DIR, 'drafts');
const PENDING_DIR = path.join(QUEUE_DIR, 'pending');
const HISTORY_DIR = path.join(QUEUE_DIR, 'history');
const SIGNAL_FILE = path.join(QUEUE_DIR, '.signal');

function ensureQueueDirs() {
  for (const dir of [QUEUE_DIR, DRAFTS_DIR, PENDING_DIR, HISTORY_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(SIGNAL_FILE)) {
    fs.writeFileSync(SIGNAL_FILE, String(Date.now()), 'utf-8');
  }
}

function touchSignal(payload = {}) {
  ensureQueueDirs();
  fs.writeFileSync(
    SIGNAL_FILE,
    JSON.stringify({ ts: Date.now(), ...payload }) + '\n',
    'utf-8'
  );
}

function resolveDocFile(slug = 'about', lang = 'en') {
  const safeLang = lang === 'zh' ? 'zh' : 'en';
  const candidate = path.join(ABOUT_DIR, `${safeLang}.md`);
  if (fs.existsSync(candidate)) return candidate;
  const fallback = path.join(ABOUT_DIR, 'en.md');
  if (fs.existsSync(fallback)) return fallback;
  return null;
}

function draftStatePath(slug = 'about', lang = 'en') {
  const safeSlug = String(slug || 'about').replace(/[^a-zA-Z0-9._-]/g, '');
  const safeLang = lang === 'zh' ? 'zh' : 'en';
  return path.join(DRAFTS_DIR, `${safeSlug}.${safeLang}.json`);
}

function readDraftState(slug = 'about', lang = 'en') {
  ensureQueueDirs();
  const p = draftStatePath(slug, lang);
  if (!fs.existsSync(p)) {
    return {
      slug,
      lang,
      globalNote: '',
      items: [],
      pendingBatchId: null,
      lastResolvedAt: null,
      lastResolvedSummary: null,
    };
  }
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (data.pendingBatchId) {
      const batchFile = path.join(PENDING_DIR, `${data.pendingBatchId}.json`);
      if (!fs.existsSync(batchFile)) {
        data.items = (data.items || []).filter((it) => it.batchId !== data.pendingBatchId);
        data.pendingBatchId = null;
        fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8');
      }
    }
    return data;
  } catch {
    return {
      slug,
      lang,
      globalNote: '',
      items: [],
      pendingBatchId: null,
      lastResolvedAt: null,
      lastResolvedSummary: null,
    };
  }
}

function writeDraftState(slug, lang, nextState) {
  ensureQueueDirs();
  const p = draftStatePath(slug, lang);
  const prev = readDraftState(slug, lang);
  const merged = {
    ...prev,
    ...nextState,
    slug,
    lang,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(p, JSON.stringify(merged, null, 2), 'utf-8');
  return merged;
}

function formatReviewMarkdown({ title, slug, lang, filePath, layoutPath, globalNote, items, batchId }) {
  const lines = [
    '## 个人主页审稿批注反馈（热响应提交）',
    '',
    `- **批次 ID**：\`${batchId}\``,
    `- **页面**：${title} (\`${slug}\`, \`lang: ${lang}\`)`,
    `- **Markdown 源文件**：\`${filePath}\``,
    `- **布局/结构源文件**：\`${layoutPath}\``,
    `- **批注条数**：${items.length}`,
  ];
  if (globalNote && globalNote.trim()) {
    lines.push('', '### 整体修改意见', globalNote.trim());
  }
  if (items.length > 0) {
    lines.push('', '### 逐处批注');
    items.forEach((it, i) => {
      const tagPart = it.tag ? ` [${it.tag}]` : '';
      lines.push('', `#### ${i + 1}. ${it.section || '正文'}${tagPart}`);
      lines.push(`> 原文摘录：${it.quote}`);
      if (it.context && it.context !== it.quote) {
        lines.push(`> 所在区块上下文：${it.context}`);
      }
      lines.push(`- **修改/批注**：${it.comment || '（见标签）'}`);
    });
  }
  return lines.join('\n');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 2 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

let isDevMode = false;

/**
 * Stamp `data-src-start` and `data-src-end` onto editable Markdown blocks in dev mode.
 */
export function rehypeDevStampSourcePos() {
  const BLOCK_TAGS = new Set(['blockquote', 'h2', 'h3', 'h4', 'h5', 'li', 'table', 'pre', 'p']);
  return (tree) => {
    if (!isDevMode) return;
    const walk = (node, parentTag = null) => {
      if (!node) return;
      if (node.type === 'element') {
        const cls = Array.isArray(node.properties?.className) ? node.properties.className : [];
        const tag = node.tagName;
        const skipInnerP = tag === 'p' && (parentTag === 'blockquote' || parentTag === 'li');
        const isSrOnly = cls.includes('sr-only');

        if (
          BLOCK_TAGS.has(tag) &&
          !skipInnerP &&
          !isSrOnly &&
          node.position?.start?.offset != null &&
          node.position?.end?.offset != null
        ) {
          node.properties = node.properties || {};
          node.properties['data-src-start'] = String(node.position.start.offset);
          node.properties['data-src-end'] = String(node.position.end.offset);
        }

        if (Array.isArray(node.children)) {
          for (const child of node.children) {
            walk(child, tag);
          }
        }
        return;
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          walk(child, parentTag);
        }
      }
    };
    walk(tree, null);
  };
}

function devReviewVitePlugin() {
  return {
    name: 'ifguo-home-dev-review-api',
    configureServer(server) {
      ensureQueueDirs();
      server.watcher.unwatch(QUEUE_DIR);

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/__dev_review/')) {
          return next();
        }

        const urlObj = new URL(req.url, 'http://localhost:4322');
        const pathname = urlObj.pathname;

        try {
          // 1) SSE stream for instant resolved notifications
          if (req.method === 'GET' && pathname === '/__dev_review/events') {
            const slug = urlObj.searchParams.get('slug') || 'about';
            const lang = urlObj.searchParams.get('lang') || 'en';
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
            });
            res.write(`data: ${JSON.stringify({ type: 'connected', slug, lang })}\n\n`);

            let watcher = null;
            let closed = false;
            const pushUpdate = () => {
              if (closed) return;
              try {
                const sigRaw = fs.existsSync(SIGNAL_FILE)
                  ? fs.readFileSync(SIGNAL_FILE, 'utf-8').trim()
                  : '';
                let sig = {};
                try {
                  sig = sigRaw.startsWith('{') ? JSON.parse(sigRaw) : {};
                } catch {}
                const state = readDraftState(slug, lang);
                res.write(
                  `data: ${JSON.stringify({
                    type: sig.type || 'sync',
                    sigSlug: sig.slug || null,
                    sigLang: sig.lang || null,
                    batchId: sig.batchId || null,
                    summary: sig.summary || null,
                    state,
                  })}\n\n`
                );
              } catch {}
            };

            try {
              watcher = fs.watch(QUEUE_DIR, { persistent: false }, (evt, filename) => {
                if (!filename || filename === '.signal' || filename.includes(slug)) {
                  setTimeout(pushUpdate, 40);
                }
              });
            } catch {}

            const heartbeat = setInterval(() => {
              if (!closed) res.write(': ping\n\n');
            }, 15000);

            req.on('close', () => {
              closed = true;
              clearInterval(heartbeat);
              if (watcher) {
                try {
                  watcher.close();
                } catch {}
              }
            });
            return;
          }

          // 2) GET / PUT annotation draft state
          if (pathname === '/__dev_review/state') {
            if (req.method === 'GET') {
              const slug = urlObj.searchParams.get('slug') || 'about';
              const lang = urlObj.searchParams.get('lang') || 'en';
              const state = readDraftState(slug, lang);
              return sendJson(res, 200, { ok: true, state });
            }
            if (req.method === 'PUT') {
              const body = await readJsonBody(req);
              const slug = body.slug || 'about';
              const lang = body.lang || 'en';
              const state = writeDraftState(slug, lang, {
                title: body.title || slug,
                globalNote: typeof body.globalNote === 'string' ? body.globalNote : '',
                items: Array.isArray(body.items) ? body.items : [],
              });
              return sendJson(res, 200, { ok: true, state });
            }
          }

          // 3) POST submit batch to Agent watcher queue
          if (req.method === 'POST' && pathname === '/__dev_review/submit') {
            const body = await readJsonBody(req);
            const slug = body.slug || 'about';
            const lang = body.lang || 'en';
            const title = body.title || 'Yifu Guo · 郭毅芙 (Homepage)';
            const globalNote = typeof body.globalNote === 'string' ? body.globalNote : '';
            const allItems = Array.isArray(body.items) ? body.items : [];
            const activeItems = allItems.filter((it) => !it.resolved);

            if (activeItems.length === 0 && !globalNote.trim()) {
              return sendJson(res, 400, { ok: false, error: '没有可提交的批注' });
            }

            const filePath = resolveDocFile(slug, lang);
            if (!filePath) {
              return sendJson(res, 404, { ok: false, error: `找不到主页源文件` });
            }

            const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
            const rand = Math.random().toString(36).slice(2, 6);
            const batchId = `batch_${ts}_${rand}`;

            const taggedItems = allItems.map((it) => ({
              ...it,
              batchId: it.batchId || batchId,
            }));

            const markdown = formatReviewMarkdown({
              title,
              slug,
              lang,
              filePath,
              layoutPath: LAYOUT_FILE,
              globalNote,
              items: taggedItems,
              batchId,
            });

            const batchPayload = {
              batchId,
              status: 'pending',
              slug,
              lang,
              title,
              filePath,
              layoutPath: LAYOUT_FILE,
              globalNote,
              items: taggedItems,
              markdown,
              submittedAt: new Date().toISOString(),
            };

            ensureQueueDirs();
            const batchFile = path.join(PENDING_DIR, `${batchId}.json`);
            fs.writeFileSync(batchFile, JSON.stringify(batchPayload, null, 2), 'utf-8');

            const state = writeDraftState(slug, lang, {
              title,
              filePath,
              layoutPath: LAYOUT_FILE,
              globalNote,
              items: taggedItems,
              pendingBatchId: batchId,
            });

            touchSignal({ type: 'submitted', slug, lang, batchId });
            return sendJson(res, 200, { ok: true, batchId, state, markdown });
          }

          // 4) GET / POST raw Markdown block or frontmatter field for inline direct editing
          if (pathname === '/__dev_review/block') {
            if (req.method === 'GET') {
              const slug = urlObj.searchParams.get('slug') || 'about';
              const lang = urlObj.searchParams.get('lang') || 'en';
              const field = urlObj.searchParams.get('field') || '';
              const filePath = resolveDocFile(slug, lang);
              if (!filePath) {
                return sendJson(res, 404, { ok: false, error: '找不到主页 Markdown 源文件' });
              }

              const fullRaw = fs.readFileSync(filePath, 'utf-8');
              const stat = fs.statSync(filePath);
              const { frontmatter, content } = parseFrontmatter(fullRaw);
              const body = content.trim();

              if (field === 'name' || field === 'nameAlt') {
                return sendJson(res, 200, {
                  ok: true,
                  field,
                  raw: String(frontmatter?.[field] || ''),
                  filePath,
                  mtimeMs: stat.mtimeMs,
                });
              }

              const start = Number(urlObj.searchParams.get('start'));
              const end = Number(urlObj.searchParams.get('end'));
              if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > body.length) {
                return sendJson(res, 400, { ok: false, error: '段落源码偏移已过期，请刷新页面后重试' });
              }

              const slice = body.slice(start, end);
              return sendJson(res, 200, {
                ok: true,
                raw: slice,
                start,
                end,
                filePath,
                mtimeMs: stat.mtimeMs,
              });
            }

            if (req.method === 'POST') {
              const body = await readJsonBody(req);
              const slug = body.slug || 'about';
              const lang = body.lang || 'en';
              const field = body.field || '';
              const originalRaw = String(body.originalRaw ?? '');
              const newRaw = String(body.newRaw ?? '');

              const filePath = resolveDocFile(slug, lang);
              if (!filePath) {
                return sendJson(res, 404, { ok: false, error: '找不到主页 Markdown 源文件' });
              }

              const fullRaw = fs.readFileSync(filePath, 'utf-8');

              if (field === 'name' || field === 'nameAlt') {
                const escaped = newRaw.trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                const re = new RegExp(
                  `^(---\\r?\\n[\\s\\S]*?^${field}:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\r\\n]*)`,
                  'm'
                );
                const updatedFull = fullRaw.replace(re, `$1"${escaped}"`);
                if (updatedFull === fullRaw && newRaw.trim() !== originalRaw.trim()) {
                  return sendJson(res, 409, { ok: false, error: `未能定位 frontmatter 中的 ${field} 字段` });
                }
                fs.writeFileSync(filePath, updatedFull, 'utf-8');
                return sendJson(res, 200, { ok: true, filePath });
              }

              const { content } = parseFrontmatter(fullRaw);
              const bodyText = content.trim();
              const bodyOffset = bodyText ? fullRaw.lastIndexOf(bodyText) : fullRaw.length;
              const start = Number(body.start);
              const end = Number(body.end);

              let actualStart = -1;
              let actualEnd = -1;

              if (
                Number.isFinite(start) &&
                Number.isFinite(end) &&
                start >= 0 &&
                end <= bodyText.length &&
                bodyText.slice(start, end) === originalRaw
              ) {
                actualStart = start;
                actualEnd = end;
              } else if (originalRaw) {
                const candidates = [];
                let idx = bodyText.indexOf(originalRaw);
                while (idx !== -1) {
                  candidates.push(idx);
                  idx = bodyText.indexOf(originalRaw, idx + 1);
                }
                if (candidates.length === 1) {
                  actualStart = candidates[0];
                  actualEnd = actualStart + originalRaw.length;
                } else if (candidates.length > 1 && Number.isFinite(start)) {
                  candidates.sort((a, b) => Math.abs(a - start) - Math.abs(b - start));
                  actualStart = candidates[0];
                  actualEnd = actualStart + originalRaw.length;
                }
              }

              if (actualStart === -1 || bodyOffset === -1) {
                return sendJson(res, 409, {
                  ok: false,
                  error: '文件内容刚刚已发生变化，请等待页面热刷新后再编辑该段',
                });
              }

              const updatedBody =
                bodyText.slice(0, actualStart) + newRaw + bodyText.slice(actualEnd);
              const updatedFull =
                fullRaw.slice(0, bodyOffset) +
                updatedBody +
                fullRaw.slice(bodyOffset + bodyText.length);

              fs.writeFileSync(filePath, updatedFull, 'utf-8');
              return sendJson(res, 200, { ok: true, filePath });
            }
          }

          return sendJson(res, 404, { ok: false, error: 'Unknown dev review endpoint' });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message || String(err) });
        }
      });
    },
  };
}

export function devReviewIntegration() {
  return {
    name: 'ifguo-home-dev-review',
    hooks: {
      'astro:config:setup': ({ command, updateConfig }) => {
        isDevMode = command === 'dev';
        if (!isDevMode) return;
        updateConfig({
          vite: {
            plugins: [devReviewVitePlugin()],
          },
        });
      },
    },
  };
}
