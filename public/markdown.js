/* Safe agent-response Markdown. The parser only supplies tokens. All displayed
   content is built with a fixed DOM tag allowlist and text nodes. Never feed
   parser-generated HTML or untrusted attributes to the DOM. */
(() => {
  'use strict';

  const tags = Object.freeze({
    paragraph: 'p', blockquote: 'blockquote', bullet_list: 'ul', ordered_list: 'ol',
    list_item: 'li', strong: 'strong', em: 'em', s: 's',
    table: 'table', thead: 'thead', tbody: 'tbody', tr: 'tr', th: 'th', td: 'td',
  });
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  let parser;

  function getParser() {
    if (!parser) {
      if (typeof window.markdownit !== 'function') return null;
      parser = window.markdownit({ html: false, linkify: false, typographer: false, maxNesting: 32 });
      // Recognize even forbidden destinations as tokens so the user sees the
      // styled label, not the local path or an unsafe href. The parser NEVER
      // renders HTML here; our separate URL policy below is the only gate.
      parser.validateLink = () => true;
      parser.normalizeLink = address => address;
    }
    return parser;
  }

  // Explicit HTTP(S) links only. No file URLs, Windows/UNC paths, credentials,
  // protocol-relative/local references, malformed URLs, or encoded controls.
  // Do not resolve relative links against DSH's privileged local origin.
  function safeHref(raw) {
    if (typeof raw !== 'string' || raw.length > 4096 || !/^https?:\/\/[^/?#]/i.test(raw) ||
        /[\u0000-\u0020\u007f-\u009f\\]/u.test(raw) ||
        /%(?:0[0-9a-f]|1[0-9a-f]|7f)|%(?![0-9a-f]{2})/i.test(raw)) return null;
    try {
      const url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      // Do not give agent output navigable links into the local application,
      // workstation, link-local/private address space, or local file server.
      if (host === 'localhost' || /\.(?:localhost|local|lan|internal|home)$/.test(host)) return null;
      if (host.startsWith('[')) {
        // Only the IPv6 global-unicast range 2000::/3 is exposed as a
        // navigable address. Mapped/compatible/local forms remain inert.
        if (!/^\[[23][0-9a-f]{3}:/i.test(host)) return null;
      } else {
        if (!host.includes('.')) return null;
        if (/^\d+(?:\.\d+){3}$/.test(host)) {
          const [a, b] = host.split('.').map(Number);
          if (a === 0 || a === 10 || a === 127 || a >= 224 ||
              (a === 100 && b >= 64 && b <= 127) ||
              (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
              (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19))) return null;
        }
      }
      return url.href;
    } catch { return null; }
  }

  function textOf(tokens) {
    let text = '';
    for (const token of tokens || []) {
      if (token.type === 'softbreak' || token.type === 'hardbreak') text += ' ';
      else if (token.type === 'image') text += token.children?.length ? textOf(token.children) : token.content || '';
      else if (['text', 'text_special', 'code_inline', 'html_inline', 'html_block'].includes(token.type))
        text += token.content || '';
    }
    return text;
  }

  function appendTokens(doc, container, tokens, options) {
    const stack = [{ node: container, close: null }];
    const current = () => stack[stack.length - 1].node;
    const appendText = value => current().append(doc.createTextNode(value));
    const open = (token, element) => {
      if (!token.hidden) current().append(element);
      stack.push({ node: token.hidden ? current() : element, close: token.type.replace(/_open$/, '_close') });
    };

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i], type = token.type;
      if (type === 'inline') {
        appendTokens(doc, current(), token.children || [], options);
      } else if (type.endsWith('_open')) {
        const base = type.slice(0, -5);
        let element;
        if (base === 'heading' && /^h[1-6]$/.test(token.tag)) {
          element = doc.createElement(token.tag);
        } else if (base === 'link') {
          const raw = token.attrGet('href');
          // A linked image can itself expose one verified preview button. Do
          // not put that interactive control inside another interactive link.
          let wrapsImage = false;
          if (options) for (let j=i+1; j<tokens.length && tokens[j].type!=='link_close'; j++)
            if (tokens[j].type==='image') { wrapsImage=true; break; }
          element = !wrapsImage && options?.link?.(raw) || null;
          if (!element) {
            const href = wrapsImage ? null : safeHref(raw);
            element = doc.createElement(href ? 'a' : 'span');
            if (href) {
              element.href = href;
              element.target = '_blank';
              element.rel = 'noopener noreferrer';
              element.referrerPolicy = 'no-referrer';
            } else element.className = 'markdown-link-inert';
          }
        } else if (own(tags, base)) {
          element = doc.createElement(tags[base]);
          if (base === 'ordered_list') {
            const raw = token.attrGet('start');
            if (raw && /^\d{1,9}$/.test(raw)) element.start = Number(raw);
          }
          if (base === 'th' || base === 'td') {
            const alignment = /^text-align:(left|center|right)$/.exec(token.attrGet('style') || '');
            if (alignment) element.classList.add('markdown-align-' + alignment[1]);
          }
        } else {
          // Unexpected tokens fail closed to complete plaintext in the caller.
          throw new Error('Unsupported Markdown opening token');
        }
        open(token, element);
      } else if (type.endsWith('_close')) {
        if (stack.length === 1 || stack[stack.length - 1].close !== type) throw new Error('Unbalanced Markdown tokens');
        stack.pop();
      } else if (type === 'fence' || type === 'code_block') {
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        code.textContent = token.content;
        pre.append(code);
        current().append(pre);
      } else if (type === 'code_inline') {
        const code = doc.createElement('code');
        code.textContent = token.content;
        current().append(code);
      } else if (type === 'image') {
        const alt = token.children?.length ? textOf(token.children) : token.content;
        // Only the caller's verified, task-scoped resource mapping may
        // supply a DOM node. No Markdown destination becomes img.src.
        const media = options?.image?.(token.attrGet('src'),alt);
        if (media) current().append(media);
        else {
          const span = doc.createElement('span');
          span.className = 'markdown-image-placeholder';
          span.textContent = '[图片：' + (alt || '未提供说明') + ']';
          current().append(span);
          const hint=options?.missingImage?.(alt);
          if(hint)current().append(hint);
        }
      } else if (type === 'hardbreak') {
        current().append(doc.createElement('br'));
      } else if (type === 'softbreak') {
        appendText('\n');
      } else if (type === 'hr') {
        current().append(doc.createElement('hr'));
      } else if (['text', 'text_special', 'html_inline', 'html_block'].includes(type)) {
        appendText(token.content || '');
      } else {
        throw new Error('Unsupported Markdown token');
      }
    }
    if (stack.length !== 1) throw new Error('Unbalanced Markdown tokens');
  }

  // Rendering is deliberately a display-only operation. Original user/agent
  // data are never rewritten. If the parser fails or an unusually large value
  // appears, preserve the entire original value as plaintext instead.
  window.renderAgentMarkdown = (target, text, options) => {
    const raw = typeof text === 'string' ? text : '';
    try {
      const md = getParser();
      if (!md || raw.length > 100_000) throw new Error('Markdown unavailable');
      const doc = target.ownerDocument;
      const fragment = doc.createDocumentFragment();
      appendTokens(doc, fragment, md.parse(raw, {}), options);
      target.replaceChildren(fragment);
      target.classList.remove('markdown-plaintext');
    } catch {
      target.textContent = raw;
      target.classList.add('markdown-plaintext');
    }
    return target;
  };
})();
