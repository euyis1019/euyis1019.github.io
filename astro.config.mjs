import { defineConfig } from 'astro/config';
import { devReviewIntegration, rehypeDevStampSourcePos } from './scripts/dev-review-plugin.mjs';

function rehypeZhDash() {
  const skipTags = new Set(['code', 'pre', 'script', 'style', 'svg', 'math']);
  const walk = (node) => {
    if (!node || !Array.isArray(node.children)) return;
    if (node.type === 'element' && skipTags.has(node.tagName)) return;
    const next = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value.includes('——')) {
        const parts = child.value.split('——');
        parts.forEach((part, idx) => {
          if (part) next.push({ type: 'text', value: part });
          if (idx < parts.length - 1) {
            next.push({
              type: 'element',
              tagName: 'span',
              properties: { className: ['zh-dash'] },
              children: [{ type: 'text', value: '——' }],
            });
          }
        });
      } else {
        walk(child);
        next.push(child);
      }
    }
    node.children = next;
  };
  return (tree) => walk(tree);
}

export default defineConfig({
  site: 'https://ifguo1019.com',
  integrations: [devReviewIntegration()],
  markdown: {
    rehypePlugins: [rehypeZhDash, rehypeDevStampSourcePos],
  },
});
