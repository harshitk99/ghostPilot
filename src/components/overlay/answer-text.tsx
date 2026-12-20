'use client';
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { splitCode } from '@/lib/split-code';

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.warn('[overlay] copy failed', err);
    }
  };
  return (
    <div className="my-1.5 overflow-hidden rounded-md border border-white/10 bg-black/40">
      <div className="flex items-center justify-between px-2 py-1 text-[10px] text-zinc-500">
        <span>{lang || 'code'}</span>
        <button type="button" onClick={() => void copy()} className="flex items-center gap-1 hover:text-zinc-200">
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="overflow-x-auto px-2 pb-2 font-mono text-[12px] leading-[1.45] text-zinc-100">{code}</pre>
    </div>
  );
}

/** Answer text with ``` blocks shown as code, also while the closing fence hasn't arrived yet. */
export function AnswerText({ text }: { text: string }) {
  return (
    <>
      {splitCode(text).map((part, i) =>
        part.type === 'code' ? (
          <CodeBlock key={i} code={part.text} lang={part.lang} />
        ) : (
          <span key={i} className="whitespace-pre-wrap">
            {part.text}
          </span>
        ),
      )}
    </>
  );
}
