#!/usr/bin/env node
/**
 * Hot-response review queue watcher & resolver CLI for Yifu Guo's homepage (ifguo1019.com).
 *
 * Modes:
 *   node scripts/watch-review.mjs --wait
 *     Blocks silently until a review batch is submitted from the local browser
 *     (`http://localhost:4322/`), prints the structured review payload,
 *     and exits 0 to wake up the background-task listener in the Agent conversation.
 *
 *   node scripts/watch-review.mjs --resolve <batchId> [--summary "已完成修改"]
 *     Archives the processed batch, removes resolved items from the active draft state,
 *     and signals open browser tabs via SSE (`/__dev_review/events`).
 *
 *   node scripts/watch-review.mjs --status
 *     Prints current pending batches and active draft counts.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const QUEUE_DIR = path.resolve(ROOT_DIR, '.review-queue');
const DRAFTS_DIR = path.join(QUEUE_DIR, 'drafts');
const PENDING_DIR = path.join(QUEUE_DIR, 'pending');
const HISTORY_DIR = path.join(QUEUE_DIR, 'history');
const SIGNAL_FILE = path.join(QUEUE_DIR, '.signal');

function ensureDirs() {
  for (const d of [QUEUE_DIR, DRAFTS_DIR, PENDING_DIR, HISTORY_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function touchSignal(payload) {
  ensureDirs();
  fs.writeFileSync(
    SIGNAL_FILE,
    JSON.stringify({ ts: Date.now(), ...payload }) + '\n',
    'utf-8'
  );
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function findNextPendingBatch(reclaimStaleMs = 15 * 60 * 1000) {
  ensureDirs();
  const files = fs
    .readdirSync(PENDING_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const now = Date.now();
  for (const f of files) {
    const full = path.join(PENDING_DIR, f);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf-8'));
      if (data.status === 'pending') {
        return { full, data };
      }
      if (data.status === 'claimed' && data.claimedAt) {
        const age = now - new Date(data.claimedAt).getTime();
        if (age > reclaimStaleMs) {
          return { full, data };
        }
      }
    } catch {}
  }
  return null;
}

function claimAndPrint({ full, data }) {
  data.status = 'claimed';
  data.claimedAt = new Date().toISOString();
  fs.writeFileSync(full, JSON.stringify(data, null, 2), 'utf-8');

  const out = [
    '[HOT_REVIEW_SUBMISSION]',
    `batchId: ${data.batchId}`,
    `slug: ${data.slug} (lang: ${data.lang})`,
    `filePath: ${data.filePath}`,
    `layoutPath: ${data.layoutPath || path.resolve(ROOT_DIR, 'src/layouts/HomeLayout.astro')}`,
    '',
    data.markdown,
    '',
    '---',
    '[ACTION_REQUIRED_AFTER_EDITING]',
    `1. Apply the requested edits to \`${data.filePath}\`, \`src/layouts/HomeLayout.astro\`, and/or \`src/styles/global.css\`.`,
    `2. Run: \`cd ${ROOT_DIR} && node scripts/watch-review.mjs --resolve ${data.batchId} --summary "<brief summary>"\``,
    `3. Re-arm listener in background (\`IsDaemon: false\`, \`WaitMsBeforeAsync: 500\`): \`cd ${ROOT_DIR} && npm run review:wait\``,
  ];
  console.log(out.join('\n'));
}

function resolveBatch(batchId, summary = '') {
  ensureDirs();
  const pendingPath = path.join(PENDING_DIR, `${batchId}.json`);
  const historyPath = path.join(HISTORY_DIR, `${batchId}.json`);

  if (!fs.existsSync(pendingPath)) {
    if (fs.existsSync(historyPath)) {
      console.log(`[review:ok] Batch ${batchId} was already resolved.`);
      return;
    }
    console.error(`[review:error] Batch ${batchId} not found in ${PENDING_DIR}`);
    process.exit(1);
  }

  const batch = JSON.parse(fs.readFileSync(pendingPath, 'utf-8'));
  const { slug, lang } = batch;
  const draftPath = path.join(DRAFTS_DIR, `${slug}.${lang}.json`);

  if (fs.existsSync(draftPath)) {
    try {
      const draft = JSON.parse(fs.readFileSync(draftPath, 'utf-8'));
      const remainingItems = (draft.items || []).filter((it) => it.batchId !== batchId);
      const nextGlobalNote =
        draft.globalNote && draft.globalNote !== batch.globalNote ? draft.globalNote : '';
      const updatedDraft = {
        ...draft,
        globalNote: nextGlobalNote,
        items: remainingItems,
        pendingBatchId: draft.pendingBatchId === batchId ? null : draft.pendingBatchId,
        lastResolvedAt: new Date().toISOString(),
        lastResolvedSummary: summary || `已完成 ${batch.items?.length || 0} 条批注修改`,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(draftPath, JSON.stringify(updatedDraft, null, 2), 'utf-8');
    } catch {}
  }

  batch.status = 'resolved';
  batch.resolvedAt = new Date().toISOString();
  batch.summary = summary || '';
  fs.writeFileSync(historyPath, JSON.stringify(batch, null, 2), 'utf-8');
  fs.unlinkSync(pendingPath);

  touchSignal({
    type: 'resolved',
    slug,
    lang,
    batchId,
    summary: summary || `已完成 ${batch.items?.length || 0} 条批注修改`,
  });

  console.log(`[review:resolved] ${batchId} (${slug}.${lang}) archived -> ${historyPath}`);
}

function printStatus() {
  ensureDirs();
  const pendingFiles = fs.readdirSync(PENDING_DIR).filter((f) => f.endsWith('.json')).sort();
  const draftFiles = fs.readdirSync(DRAFTS_DIR).filter((f) => f.endsWith('.json')).sort();

  console.log(`Pending batches (${pendingFiles.length}):`);
  for (const f of pendingFiles) {
    const b = JSON.parse(fs.readFileSync(path.join(PENDING_DIR, f), 'utf-8'));
    console.log(`  - ${b.batchId} [${b.status}] ${b.slug}.${b.lang} (${b.items?.length || 0} items)`);
  }
  console.log(`Active drafts (${draftFiles.length}):`);
  for (const f of draftFiles) {
    const d = JSON.parse(fs.readFileSync(path.join(DRAFTS_DIR, f), 'utf-8'));
    if ((d.items?.length || 0) > 0 || (d.globalNote && d.globalNote.trim())) {
      console.log(`  - ${d.slug}.${d.lang}: ${d.items?.length || 0} items, pendingBatch=${d.pendingBatchId || 'none'}`);
    }
  }
}

const args = process.argv.slice(2);

if (args.includes('--status')) {
  printStatus();
  process.exit(0);
}

const resolveId = getArgValue(args, '--resolve');
if (resolveId) {
  const summary = getArgValue(args, '--summary') || '';
  resolveBatch(resolveId, summary);
  process.exit(0);
}

if (args.includes('--wait') || args.length === 0) {
  ensureDirs();
  const immediate = findNextPendingBatch();
  if (immediate) {
    claimAndPrint(immediate);
    process.exit(0);
  }

  let done = false;
  let watcher = null;
  let timer = null;

  const check = () => {
    if (done) return;
    const hit = findNextPendingBatch();
    if (hit) {
      done = true;
      if (watcher) {
        try {
          watcher.close();
        } catch {}
      }
      if (timer) clearInterval(timer);
      claimAndPrint(hit);
      process.exit(0);
    }
  };

  try {
    watcher = fs.watch(PENDING_DIR, () => {
      setTimeout(check, 60);
    });
  } catch {}

  timer = setInterval(check, 1200);
}
