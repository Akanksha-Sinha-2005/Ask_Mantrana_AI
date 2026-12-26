import React, { useMemo, useState, memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { Check, Copy } from 'lucide-react';
import {
  ConfidenceLevel,
  countConfidenceSegments,
  remarkConfidenceHighlights,
} from '../utils/confidenceMarkup';

interface CodeBlockProps {
  language: string;
  value: string;
}

const CodeBlock: React.FC<CodeBlockProps> = ({ language, value }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="my-3.5 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-100">
      <div className="flex items-center justify-between px-3.5 py-2 bg-slate-900 border-b border-slate-800 text-xs text-slate-400">
        <span className="font-mono lowercase tracking-tight">{language || 'text'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          title="Copy code"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 text-teal-400" />
              <span className="text-teal-400">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <div className="overflow-x-auto text-[13px] leading-relaxed">
        <SyntaxHighlighter
          language={language || 'text'}
          style={oneDark}
          customStyle={{
            margin: 0,
            padding: '1rem',
            background: 'transparent',
            fontSize: '13px',
          }}
          codeTagProps={{
            style: {
              fontFamily: 'var(--font-mono)',
            },
          }}
        >
          {value}
        </SyntaxHighlighter>
      </div>
    </div>
  );
};

interface MarkdownRendererProps {
  content: string;
  showConfidenceHighlights?: boolean;
}

const CONFIDENCE_META: Record<
  ConfidenceLevel,
  {
    label: string;
    tooltip: string;
    markClass: string;
    activeMarkClass: string;
    dimMarkClass: string;
    swatchClass: string;
  }
> = {
  fact: {
    label: 'Verified fact',
    tooltip: 'Verified fact — grounded in established knowledge or provided sources',
    markClass:
      'bg-emerald-100/90 dark:bg-emerald-900/45 text-emerald-950 dark:text-emerald-100 underline decoration-emerald-600/75 dark:decoration-emerald-400/75 decoration-[1.5px] underline-offset-[3px] rounded-[3px] px-0.5 py-[1px] transition-opacity duration-150',
    activeMarkClass:
      'bg-emerald-200 dark:bg-emerald-800/75 text-emerald-950 dark:text-emerald-50 ring-1 ring-emerald-500/70',
    dimMarkClass: 'bg-transparent text-inherit no-underline opacity-55',
    swatchClass: 'bg-emerald-500',
  },
  inference: {
    label: 'Logical inference',
    tooltip: 'Logical inference — reasoned conclusion derived from available evidence',
    markClass:
      'bg-amber-100/95 dark:bg-amber-900/45 text-amber-950 dark:text-amber-100 underline decoration-amber-600/80 dark:decoration-amber-400/80 decoration-dashed decoration-[1.5px] underline-offset-[3px] rounded-[3px] px-0.5 py-[1px] transition-opacity duration-150',
    activeMarkClass:
      'bg-amber-200 dark:bg-amber-800/75 text-amber-950 dark:text-amber-50 ring-1 ring-amber-500/70',
    dimMarkClass: 'bg-transparent text-inherit no-underline opacity-55',
    swatchClass: 'bg-amber-500',
  },
  guess: {
    label: 'Needs fact-check',
    tooltip: 'Low-confidence guess — speculative or uncertain claim requiring human fact-checking',
    markClass:
      'bg-rose-100/95 dark:bg-rose-900/45 text-rose-950 dark:text-rose-100 underline decoration-rose-600/85 dark:decoration-rose-400/85 decoration-wavy decoration-[1.5px] underline-offset-[3px] rounded-[3px] px-0.5 py-[1px] transition-opacity duration-150',
    activeMarkClass:
      'bg-rose-200 dark:bg-rose-800/75 text-rose-950 dark:text-rose-50 ring-1 ring-rose-500/70',
    dimMarkClass: 'bg-transparent text-inherit no-underline opacity-55',
    swatchClass: 'bg-rose-500',
  },
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(
  ({ content, showConfidenceHighlights = true }) => {
    const [focusedLevel, setFocusedLevel] = useState<ConfidenceLevel | null>(null);
    const [highlightsVisible, setHighlightsVisible] = useState(showConfidenceHighlights);

    const effectiveVisible = showConfidenceHighlights && highlightsVisible;

    const counts = useMemo(() => countConfidenceSegments(content), [content]);

    const remarkPlugins = useMemo(
      () => [
        remarkGfm,
        remarkMath,
        [remarkConfidenceHighlights, { enabled: effectiveVisible }] as const,
      ],
      [effectiveVisible]
    );

    const toggleFocusLevel = (level: ConfidenceLevel) => {
      setFocusedLevel((prev) => (prev === level ? null : level));
    };

    return (
      <div
        dir="auto"
        className="prose prose-slate dark:prose-invert max-w-none text-[15px] leading-[1.65] break-words space-y-3"
      >
        <ReactMarkdown
          remarkPlugins={remarkPlugins as any}
          rehypePlugins={[rehypeKatex]}
          components={{
            mark: ({ children, ...props }) => {
              const rawConf = (props as Record<string, unknown>)['data-confidence'];
              const level: ConfidenceLevel | null =
                rawConf === 'fact' || rawConf === 'inference' || rawConf === 'guess'
                  ? rawConf
                  : null;
              if (!level || !effectiveVisible) {
                return <>{children}</>;
              }
              const meta = CONFIDENCE_META[level];
              const isDimmed = focusedLevel !== null && focusedLevel !== level;
              const isFocused = focusedLevel === level;
              return (
                <mark
                  data-confidence={level}
                  title={meta.tooltip}
                  className={`${meta.markClass} ${
                    isFocused ? meta.activeMarkClass : isDimmed ? meta.dimMarkClass : ''
                  }`}
                >
                  {children}
                </mark>
              );
            },
          h1: ({ children }) => (
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100 mt-5 mb-2.5">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-100 mt-4 mb-2">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 mt-3.5 mb-1.5">
              {children}
            </h3>
          ),
          p: ({ children }) => (
            <p dir="auto" className="my-2 text-slate-800 dark:text-slate-200 leading-[1.68]">
              {children}
            </p>
          ),
          ul: ({ children }) => (
            <ul dir="auto" className="list-disc pl-5 my-2.5 space-y-1.5 text-slate-800 dark:text-slate-200">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol dir="auto" className="list-decimal pl-5 my-2.5 space-y-1.5 text-slate-800 dark:text-slate-200">
              {children}
            </ol>
          ),
          li: ({ children }) => (
            <li dir="auto" className="leading-[1.6]">
              {children}
            </li>
          ),
          blockquote: ({ children }) => (
            <blockquote
              dir="auto"
              className="my-3 px-4 py-3 rounded-xl bg-slate-100/80 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 italic"
            >
              {children}
            </blockquote>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-teal-700 dark:text-teal-400 underline underline-offset-2 hover:text-teal-600 dark:hover:text-teal-300 transition-colors break-all"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="my-4 overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
              <table className="w-full border-collapse text-left text-sm tabular-nums">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-slate-100 dark:bg-slate-900/90 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-800">
              {children}
            </thead>
          ),
          th: ({ children }) => (
            <th className="px-3.5 py-2.5 font-semibold text-xs tracking-wide whitespace-nowrap">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-3.5 py-2.5 border-t border-slate-200/70 dark:border-slate-800/70 text-slate-700 dark:text-slate-300 align-top">
              {children}
            </td>
          ),
          code: ({ className, children, ...props }) => {
            const match = /language-([\w-]+)/.exec(className || '');
            const rawCode = String(children).replace(/\n$/, '');
            const isBlock = Boolean(match) || rawCode.includes('\n');

            if (isBlock) {
              return <CodeBlock language={match?.[1] || 'text'} value={rawCode} />;
            }

            return (
              <code
                className="px-1.5 py-0.5 rounded-md bg-slate-200/70 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-mono text-[13px]"
                {...props}
              >
                {children}
              </code>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>

      {showConfidenceHighlights && counts.total > 0 && (
        <div className="pt-2.5 mt-3 border-t border-slate-200/70 dark:border-slate-800/70 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
          {(['fact', 'inference', 'guess'] as const).map((level) => {
            const count = counts[level];
            if (count === 0) return null;
            const meta = CONFIDENCE_META[level];
            const isActive = focusedLevel === level;
            return (
              <button
                key={level}
                type="button"
                onClick={() => toggleFocusLevel(level)}
                disabled={!effectiveVisible}
                title={`Click to isolate ${meta.label.toLowerCase()} highlights`}
                className={`inline-flex items-center gap-1.5 cursor-pointer transition-opacity whitespace-nowrap shrink-0 tabular-nums disabled:cursor-default disabled:opacity-40 ${
                  isActive
                    ? 'font-semibold text-slate-900 dark:text-slate-100 underline underline-offset-4'
                    : focusedLevel && !isActive
                      ? 'opacity-45 hover:opacity-80'
                      : 'hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`inline-block w-2.5 h-1.5 rounded-[2px] ${meta.swatchClass}`}
                />
                <span>
                  {count} {level === 'fact' ? 'verified' : level === 'inference' ? (count === 1 ? 'inference' : 'inferences') : 'check'}
                </span>
              </button>
            );
          })}
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
          <button
            type="button"
            onClick={() => {
              setHighlightsVisible((prev) => !prev);
              setFocusedLevel(null);
            }}
            className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 underline underline-offset-2 cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            {effectiveVisible ? 'Hide highlights' : 'Show highlights'}
          </button>
        </div>
      )}
    </div>
  );
});

MarkdownRenderer.displayName = 'MarkdownRenderer';
