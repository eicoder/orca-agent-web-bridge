// Extracts clean assistant answer text/Markdown from a specific ChatGPT data-turn-key container.
// Strictly excludes [data-turn-activity-window] (internal reasoning) and [data-markdown-copy="exclude"] UI chrome.
import { evalOnBrowserPage } from '../page-eval.ts'

export interface ExtractedTurnAnswer {
  ok: boolean
  markdown: string
  plainText: string
  /** Full user message text in the same ChatGPT turn (used for explicit /awb trigger validation). */
  userText: string
  errorCode?: string
  message?: string
}

export async function extractTurnAnswerMarkdown(
  pageId: string,
  turnKey: string,
  expectUrl?: string
): Promise<ExtractedTurnAnswer> {
  const spec = JSON.stringify({ turnKey })
  const expr = String.raw`(() => {
    const spec = ${spec};
    const turn = document.querySelector('[data-turn-key="' + CSS.escape(spec.turnKey) + '"]');
    if (!turn) return { ok: false, errorCode: 'turn_not_matched', message: '目标回合已不在当前 DOM 中（可能被滚动卸载）。' };

    const userRoot = turn.querySelector('[data-user-message-bubble], [data-message-author-role="user"]');
    let userText = '';
    if (userRoot) {
      const uclone = userRoot.cloneNode(true);
      for (const el of uclone.querySelectorAll('button, svg, style, script, [aria-hidden="true"], [data-markdown-copy="exclude"]')) {
        el.remove();
      }
      userText = String(uclone.innerText || uclone.textContent || '').replace(/\r\n?/g, '\n').trim();
    }

    const ansRoot = turn.querySelector('[data-turn-response="answer"], [data-transcript-key^="assistant-message-"], [data-message-author-role="assistant"]');
    if (!ansRoot) return { ok: true, markdown: '', plainText: '', userText };

    const clone = ansRoot.cloneNode(true);
    // Strictly remove reasoning/activity windows, screen-reader labels and UI chrome buttons
    for (const el of clone.querySelectorAll('[data-turn-activity-window], [data-markdown-copy="exclude"], .sr-only, button, nav, [role="toolbar"], style, script, svg, noscript')) {
      el.remove();
    }

    const collapseInline = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ');

    const serializeChildren = (node, ctx) => {
      let out = '';
      for (const child of node.childNodes) {
        out += serializeNode(child, ctx);
      }
      return out;
    };

    const serializeTable = (table) => {
      const rows = [...table.querySelectorAll('tr')].map((tr) =>
        [...tr.children]
          .filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
          .map((cell) => serializeChildren(cell, { inTable: true }).replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|'))
      ).filter((r) => r.length > 0);
      if (rows.length === 0) return '';
      const colCount = Math.max(...rows.map((r) => r.length));
      const pad = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push('');
        return '| ' + copy.join(' | ') + ' |';
      };
      const sep = '| ' + new Array(colCount).fill('---').join(' | ') + ' |';
      return '\n\n' + pad(rows[0]) + '\n' + sep + '\n' + rows.slice(1).map(pad).join('\n') + '\n\n';
    };

    const serializeNode = (node, ctx) => {
      if (node.nodeType === 3) {
        return ctx.inPre ? String(node.nodeValue || '') : collapseInline(node.nodeValue || '');
      }
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toUpperCase();

      if (tag === 'BR') return ctx.inTable ? ' ' : '\n';
      if (tag === 'HR') return '\n\n---\n\n';

      if (tag === 'PRE') {
        const codeEl = node.querySelector('code');
        const cls = (codeEl && codeEl.className) || '';
        const langMatch = String(cls).match(/language-([A-Za-z0-9_+-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        const rawCode = (codeEl ? codeEl.textContent : node.textContent) || '';
        const cleanCode = rawCode.replace(/\r\n?/g, '\n').replace(/\n$/, '');
        const fence = String.fromCharCode(96, 96, 96);
        return '\n\n' + fence + lang + '\n' + cleanCode + '\n' + fence + '\n\n';
      }

      if (tag === 'CODE') {
        if (ctx.inPre) return node.textContent || '';
        const txt = (node.textContent || '').replace(/\r\n?/g, '\n');
        if (txt.includes('\n')) {
          const cls = node.className || '';
          const langMatch = String(cls).match(/language-([A-Za-z0-9_+-]+)/i);
          const lang = langMatch ? langMatch[1] : '';
          const fence = String.fromCharCode(96, 96, 96);
          return '\n\n' + fence + lang + '\n' + txt.replace(/\n$/, '') + '\n' + fence + '\n\n';
        }
        const tick = String.fromCharCode(96);
        return tick + txt + tick;
      }

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag.slice(1));
        const body = serializeChildren(node, ctx).trim();
        return body ? '\n\n' + '#'.repeat(level) + ' ' + body + '\n\n' : '';
      }

      if (tag === 'STRONG' || tag === 'B') {
        const body = serializeChildren(node, ctx).trim();
        return body ? '**' + body + '**' : '';
      }

      if (tag === 'EM' || tag === 'I') {
        const body = serializeChildren(node, ctx).trim();
        return body ? '*' + body + '*' : '';
      }

      if (tag === 'DEL' || tag === 'S') {
        const body = serializeChildren(node, ctx).trim();
        return body ? '~~' + body + '~~' : '';
      }

      if (tag === 'A') {
        const href = node.getAttribute('href') || '';
        const label = serializeChildren(node, ctx).trim();
        if (href && /^https?:\/\//i.test(href) && label && label !== href) {
          return '[' + label + '](' + href + ')';
        }
        return label || href;
      }

      if (tag === 'BLOCKQUOTE') {
        const body = serializeChildren(node, ctx).trim();
        if (!body) return '';
        return '\n\n' + body.split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
      }

      if (tag === 'TABLE') {
        return serializeTable(node);
      }

      if (tag === 'UL' || tag === 'OL') {
        const ordered = tag === 'OL';
        const depth = ctx.listDepth || 0;
        const indent = '  '.repeat(depth);
        let idx = Number(node.getAttribute('start') || 1);
        const lines = [];
        for (const child of node.children) {
          if (child.tagName.toUpperCase() !== 'LI') continue;
          const itemText = serializeChildren(child, { ...ctx, listDepth: depth + 1 }).trim();
          if (!itemText) continue;
          const prefix = ordered ? (idx + '. ') : '- ';
          idx += 1;
          const itemLines = itemText.split('\n');
          lines.push(indent + prefix + itemLines[0]);
          for (const rest of itemLines.slice(1)) {
            lines.push(rest.startsWith('  ') ? rest : indent + '  ' + rest);
          }
        }
        return lines.length > 0 ? '\n' + lines.join('\n') + '\n' : '';
      }

      if (tag === 'P') {
        const body = serializeChildren(node, ctx).trim();
        return body ? '\n\n' + body + '\n\n' : '';
      }

      if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
        const body = serializeChildren(node, ctx);
        return body;
      }

      return serializeChildren(node, ctx);
    };

    const markdown = serializeChildren(clone, { inPre: false, inTable: false, listDepth: 0 })
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const plainText = (clone.innerText || clone.textContent || '').replace(/\r\n?/g, '\n').trim();
    return { ok: true, markdown, plainText, userText };
  })()`

  const res = await evalOnBrowserPage(pageId, expr, {
    ...(expectUrl ? { expectUrl } : {}),
    timeoutMs: 15000,
    maxOutputChars: 512 * 1024
  })
  if (!res.ok || !res.value || typeof res.value !== 'object') {
    return {
      ok: false,
      markdown: '',
      plainText: '',
      userText: '',
      errorCode: res.errorCode ?? 'extract_failed',
      message: res.message ?? '提取目标回合正文失败。'
    }
  }
  const data = res.value as Record<string, unknown>
  if (data.ok !== true) {
    return {
      ok: false,
      markdown: '',
      plainText: '',
      userText: '',
      errorCode: typeof data.errorCode === 'string' ? data.errorCode : 'extract_failed',
      message: typeof data.message === 'string' ? data.message : '提取目标回合正文失败。'
    }
  }
  return {
    ok: true,
    markdown: typeof data.markdown === 'string' ? data.markdown : '',
    plainText: typeof data.plainText === 'string' ? data.plainText : '',
    userText: typeof data.userText === 'string' ? data.userText : ''
  }
}
