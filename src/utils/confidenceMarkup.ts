export type ConfidenceLevel = 'fact' | 'inference' | 'guess';

export interface ConfidenceCounts {
  fact: number;
  inference: number;
  guess: number;
  total: number;
}

const CONFIDENCE_TAG_MAP: Record<string, ConfidenceLevel> = {
  fact: 'fact',
  verified: 'fact',
  'verified-fact': 'fact',
  'verified fact': 'fact',
  green: 'fact',
  inference: 'inference',
  inferred: 'inference',
  logical: 'inference',
  'logical-inference': 'inference',
  'logical inference': 'inference',
  yellow: 'inference',
  amber: 'inference',
  guess: 'guess',
  uncertain: 'guess',
  low: 'guess',
  'low-confidence': 'guess',
  'low confidence': 'guess',
  unverified: 'guess',
  speculation: 'guess',
  red: 'guess',
};

const OPEN_TAG_RE = /\[\[\s*(fact|verified(?:\s*[- ]?fact)?|green|inference|inferred|logical(?:\s*[- ]?inference)?|yellow|amber|guess|uncertain|low(?:\s*[- ]?confidence)?|unverified|speculation|red)\s*:\s*/gi;

function normalizeConfidenceLevel(rawLabel: string): ConfidenceLevel | null {
  const key = rawLabel.trim().toLowerCase().replace(/\s+/g, ' ');
  return CONFIDENCE_TAG_MAP[key] || null;
}

/**
 * Strip inline [[fact:...]], [[inference:...]], [[guess:...]] tags while keeping inner text intact.
 * Safe for Copy, Text-to-Speech, chat export, and cross-referenced chat context.
 */
export function stripConfidenceTags(text: string): string {
  if (!text || !text.includes('[[')) return text;
  // Remove opening tag markers (skipping fenced code blocks)
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // keep fenced code untouched
      let result = '';
      let cursor = 0;
      const openStack: number[] = [];

      while (cursor < part.length) {
        if (part[cursor] === '`' && !part.startsWith('``', cursor)) {
          // Skip inline code span
          const closeTick = part.indexOf('`', cursor + 1);
          if (closeTick !== -1) {
            result += part.slice(cursor, closeTick + 1);
            cursor = closeTick + 1;
            continue;
          }
        }

        if (part[cursor] === '[' && part[cursor + 1] === '[') {
          OPEN_TAG_RE.lastIndex = cursor;
          const m = OPEN_TAG_RE.exec(part);
          if (m && m.index === cursor) {
            openStack.push(1);
            cursor += m[0].length;
            continue;
          }
        }

        if (openStack.length > 0 && part[cursor] === ']' && part[cursor + 1] === ']') {
          openStack.pop();
          cursor += 2;
          continue;
        }

        result += part[cursor];
        cursor += 1;
      }

      return result;
    })
    .join('');
}

/**
 * Count confidence highlight segments in a message string (excluding fenced code blocks).
 */
export function countConfidenceSegments(text: string): ConfidenceCounts {
  const counts: ConfidenceCounts = { fact: 0, inference: 0, guess: 0, total: 0 };
  if (!text || !text.includes('[[')) return counts;

  const parts = text.split(/(```[\s\S]*?```)/g);
  for (let idx = 0; idx < parts.length; idx += 2) {
    const segment = parts[idx];
    OPEN_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = OPEN_TAG_RE.exec(segment)) !== null) {
      const level = normalizeConfidenceLevel(m[1]);
      if (level) {
        counts[level] += 1;
        counts.total += 1;
      }
    }
  }
  return counts;
}

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: Record<string, unknown>;
}

const SKIP_CONTAINERS = new Set(['code', 'inlineCode', 'html', 'math', 'inlineMath']);

/**
 * Transform an array of inline mdast sibling nodes so [[fact: ...]], [[inference: ...]],
 * and [[guess: ...]] spans become `<mark data-confidence="...">` elements, even when
 * nested Markdown (**bold**, *italic*, [links](url), `code`) appears inside the highlight.
 */
function transformInlineChildren(children: MdastNode[], enabled: boolean): MdastNode[] {
  // Flatten into a stream of text tokens and preserved non-text nodes
  const out: MdastNode[] = [];
  const stack: Array<{ level: ConfidenceLevel; children: MdastNode[] }> = [];

  const appendNode = (node: MdastNode) => {
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      out.push(node);
    }
  };

  const appendText = (text: string) => {
    if (!text) return;
    appendNode({ type: 'text', value: text });
  };

  const flushTopMark = () => {
    const frame = stack.pop();
    if (!frame) return;
    if (!enabled) {
      for (const child of frame.children) {
        appendNode(child);
      }
      return;
    }
    const markNode: MdastNode = {
      type: 'confidenceMark',
      children: frame.children,
      data: {
        hName: 'mark',
        hProperties: {
          'data-confidence': frame.level,
        },
      },
    };
    appendNode(markNode);
  };

  for (const child of children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const val = child.value;
      if (!val.includes('[[') && stack.length === 0) {
        appendNode(child);
        continue;
      }

      let cursor = 0;
      let buf = '';
      while (cursor < val.length) {
        if (val[cursor] === '[' && val[cursor + 1] === '[') {
          OPEN_TAG_RE.lastIndex = cursor;
          const m = OPEN_TAG_RE.exec(val);
          if (m && m.index === cursor) {
            const level = normalizeConfidenceLevel(m[1]);
            if (level) {
              if (buf) {
                appendText(buf);
                buf = '';
              }
              stack.push({ level, children: [] });
              cursor += m[0].length;
              continue;
            }
          }
        }

        if (stack.length > 0 && val[cursor] === ']' && val[cursor + 1] === ']') {
          if (buf) {
            appendText(buf);
            buf = '';
          }
          flushTopMark();
          cursor += 2;
          continue;
        }

        buf += val[cursor];
        cursor += 1;
      }
      if (buf) {
        appendText(buf);
      }
    } else {
      // Recurse into non-skipped child containers (e.g. strong, emphasis, link)
      if (!SKIP_CONTAINERS.has(child.type) && Array.isArray(child.children)) {
        const cloned: MdastNode = {
          ...child,
          children: transformInlineChildren(child.children, enabled),
        };
        appendNode(cloned);
      } else {
        appendNode(child);
      }
    }
  }

  // Gracefully close any unclosed mark (e.g., while tokens are actively streaming)
  while (stack.length > 0) {
    flushTopMark();
  }

  return out;
}

function walkMdast(node: MdastNode, enabled: boolean): void {
  if (!node || SKIP_CONTAINERS.has(node.type) || !Array.isArray(node.children)) {
    return;
  }

  // Check if this node directly holds inline phrasing content that could contain [[...]]
  const hasTextChild = node.children.some(
    (c) =>
      c.type === 'text' ||
      c.type === 'strong' ||
      c.type === 'emphasis' ||
      c.type === 'link' ||
      c.type === 'delete'
  );

  if (
    hasTextChild &&
    (node.type === 'paragraph' ||
      node.type === 'tableCell' ||
      node.type === 'heading' ||
      node.type === 'emphasis' ||
      node.type === 'strong' ||
      node.type === 'delete' ||
      node.type === 'link')
  ) {
    node.children = transformInlineChildren(node.children, enabled);
    return;
  }

  for (const child of node.children) {
    walkMdast(child, enabled);
  }
}

/**
 * Custom remark plugin for react-markdown that safely converts inline
 * [[fact: ...]], [[inference: ...]], and [[guess: ...]] markup into
 * semantic <mark data-confidence="..."> nodes without raw HTML injection.
 */
export function remarkConfidenceHighlights(options?: { enabled?: boolean }) {
  const enabled = options?.enabled !== false;
  return (tree: MdastNode) => {
    walkMdast(tree, enabled);
  };
}
