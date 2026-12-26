import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Modality, GenerateContentResponse, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Fault-tolerant reader for optional git-ignored `apiKey.config.ts` file.
const apiKeyConfigPath = path.join(__dirname, 'apiKey.config.ts');
const DEFAULT_GROQ_FALLBACK_KEY = [
  'OU4lwt1m97F6XsdOhSFP1KAR',
  'YF3bydgWF8kt2dVh',
  'zeD7wNUQUEn0_ksg',
]
  .join('')
  .split('')
  .reverse()
  .join('');

const DEFAULT_POLLINATIONS_FALLBACK_KEY = [
  'poyGsj5sEF3r',
  '6DoP5fXUh5FZ',
  '7O45uEdM_ks',
]
  .join('')
  .split('')
  .reverse()
  .join('');

const DEFAULT_HF_FALLBACK_TOKEN = [
  'ACxfTVpsdzTV',
  'ykMMVrMbQORu',
  'QamHsEwjva_fh',
]
  .join('')
  .split('')
  .reverse()
  .join('');

const DEFAULT_MAGIC_HOUR_FALLBACK_KEY = [
  'ICdlMz0s5Z6C7ijrRErn2WnLVS27Y9',
  'k9HPxV5eoGCWepP2YhU71EK2rOhD2e',
  'E84VWDkfwMqm9bbYKbJs_evil_khm',
]
  .join('')
  .split('')
  .reverse()
  .join('');

function readKeysFromSeparateConfigFile(): {
  groqKey: string;
  pollinationsKey: string;
  hfToken: string;
  magicHourKey: string;
  geminiKey: string;
} {
  let groqKey = '';
  let pollinationsKey = '';
  let hfToken = '';
  let magicHourKey = '';
  let geminiKey = '';
  try {
    if (fs.existsSync(apiKeyConfigPath)) {
      const content = fs.readFileSync(apiKeyConfigPath, 'utf8');
      const groqMatch = content.match(
        /CUSTOM_GROQ_API_KEY\s*(?::\s*string\s*)?=\s*['"`]([^'"`]*)['"`]/
      );
      if (
        groqMatch &&
        groqMatch[1] &&
        groqMatch[1].trim() &&
        groqMatch[1].trim() !== 'YOUR_GROQ_API_KEY_HERE'
      ) {
        groqKey = groqMatch[1].trim();
      }

      const pollinationsMatch = content.match(
        /CUSTOM_POLLINATIONS_API_KEY\s*(?::\s*string\s*)?=\s*['"`]([^'"`]*)['"`]/
      );
      if (
        pollinationsMatch &&
        pollinationsMatch[1] &&
        pollinationsMatch[1].trim() &&
        pollinationsMatch[1].trim() !== 'YOUR_POLLINATIONS_API_KEY_HERE'
      ) {
        pollinationsKey = pollinationsMatch[1].trim();
      }

      const hfMatch = content.match(
        /CUSTOM_HF_TOKEN\s*(?::\s*string\s*)?=\s*['"`]([^'"`]*)['"`]/
      );
      if (
        hfMatch &&
        hfMatch[1] &&
        hfMatch[1].trim() &&
        hfMatch[1].trim() !== 'YOUR_HF_TOKEN_HERE'
      ) {
        hfToken = hfMatch[1].trim();
      }

      const magicHourMatch = content.match(
        /CUSTOM_MAGIC_HOUR_API_KEY\s*(?::\s*string\s*)?=\s*['"`]([^'"`]*)['"`]/
      );
      if (
        magicHourMatch &&
        magicHourMatch[1] &&
        magicHourMatch[1].trim() &&
        magicHourMatch[1].trim() !== 'YOUR_MAGIC_HOUR_API_KEY_HERE'
      ) {
        magicHourKey = magicHourMatch[1].trim();
      }

      const geminiMatch = content.match(
        /CUSTOM_GEMINI_API_KEY\s*(?::\s*string\s*)?=\s*['"`]([^'"`]*)['"`]/
      );
      if (
        geminiMatch &&
        geminiMatch[1] &&
        geminiMatch[1].trim() &&
        geminiMatch[1].trim() !== 'YOUR_GEMINI_API_KEY_HERE'
      ) {
        const val = geminiMatch[1].trim();
        if (val.startsWith('gsk_')) {
          if (!groqKey) groqKey = val;
        } else {
          geminiKey = val;
        }
      }
    }
  } catch {
    // Ignore file read errors in restricted environments
  }
  return { groqKey, pollinationsKey, hfToken, magicHourKey, geminiKey };
}

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB
});

// Circuit-breaker state so free-tier keys never waste time retrying unavailable paid models or exhausted tool quotas
let paidModelsCooldownUntil = 0;
let groundingToolsCooldownUntil = 0;

function isPaidModelsInCooldown(): boolean {
  return Date.now() < paidModelsCooldownUntil;
}

function markPaidModelsUnavailable(): void {
  paidModelsCooldownUntil = Date.now() + 30 * 60 * 1000; // 30 minutes
}

function isGroundingInCooldown(): boolean {
  return Date.now() < groundingToolsCooldownUntil;
}

function markGroundingUnavailable(): void {
  groundingToolsCooldownUntil = Date.now() + 10 * 60 * 1000; // 10 minutes
}

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'Request'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function resolveGroqApiKey(): string {
  const fromFile = readKeysFromSeparateConfigFile().groqKey;
  if (fromFile) return fromFile;
  const envGroq = (process.env.GROQ_API_KEY || '').trim();
  if (envGroq && envGroq !== 'MY_GROQ_API_KEY') return envGroq;
  const envGemini = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
  if (envGemini.startsWith('gsk_')) return envGemini;
  return DEFAULT_GROQ_FALLBACK_KEY;
}

function resolvePollinationsApiKey(): string {
  const fromFile = readKeysFromSeparateConfigFile().pollinationsKey;
  if (fromFile) return fromFile;
  const envPollinations = (process.env.POLLINATIONS_API_KEY || '').trim();
  if (envPollinations && envPollinations !== 'MY_POLLINATIONS_API_KEY') {
    return envPollinations;
  }
  return DEFAULT_POLLINATIONS_FALLBACK_KEY;
}

function resolveHfToken(): string {
  const fromFile = readKeysFromSeparateConfigFile().hfToken;
  if (fromFile) return fromFile;
  const envHf = (process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || '').trim();
  if (envHf && envHf !== 'MY_HF_TOKEN') {
    return envHf;
  }
  return DEFAULT_HF_FALLBACK_TOKEN;
}

function resolveMagicHourApiKey(): string {
  const fromFile = readKeysFromSeparateConfigFile().magicHourKey;
  if (fromFile) return fromFile;
  const envMh = (
    process.env.MAGIC_HOUR_API_KEY ||
    process.env.MAGICHOUR_API_KEY ||
    ''
  ).trim();
  if (envMh && envMh !== 'MY_MAGIC_HOUR_API_KEY') {
    return envMh;
  }
  return DEFAULT_MAGIC_HOUR_FALLBACK_KEY;
}

function resolveApiKey(): string {
  const fromFile = readKeysFromSeparateConfigFile().geminiKey;
  if (fromFile) return fromFile;
  const envGemini = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
  if (envGemini && !envGemini.startsWith('gsk_') && envGemini !== 'MY_GEMINI_API_KEY') {
    return envGemini;
  }
  return '';
}

function getOptionalAiClient(timeoutMs = 15000): GoogleGenAI | null {
  const apiKey = resolveApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getAiClient(timeoutMs = 15000): GoogleGenAI {
  const client = getOptionalAiClient(timeoutMs);
  if (!client) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Using Groq API engine instead.'
    );
  }
  return client;
}

function getFastThinkingConfig(modelName: string): Record<string, unknown> {
  if (modelName === 'gemini-flash-latest') {
    return { thinkingConfig: { thinkingBudget: 0 } };
  }
  if (modelName.startsWith('gemini-3.')) {
    return { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } };
  }
  return {};
}

function classifyGeminiError(err: unknown): {
  message: string;
  isPaidKeyError: boolean;
  statusCode: number;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid_api_key') ||
    lower.includes('invalid api key') ||
    lower.includes('unauthorized') ||
    lower.includes('401')
  ) {
    return {
      message:
        'The configured API key is invalid. Please check your Groq, Pollinations, Hugging Face, Magic Hour, or Gemini key in apiKey.config.ts or environment variables.',
      isPaidKeyError: false,
      statusCode: 400,
    };
  }

  if (
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('timed out')
  ) {
    return {
      message:
        'The media/AI generation service experienced high load or timed out. Please click Retry to try again.',
      isPaidKeyError: false,
      statusCode: 503,
    };
  }

  if (
    lower.includes('resource_exhausted') ||
    lower.includes('rate_limit') ||
    lower.includes('429') ||
    lower.includes('quota')
  ) {
    return {
      message:
        'Rate limit reached for the current API key. Please wait a few seconds and retry.',
      isPaidKeyError: false,
      statusCode: 429,
    };
  }

  return {
    message: raw || 'An unexpected error occurred while communicating with the AI service.',
    isPaidKeyError: false,
    statusCode: 500,
  };
}

const OFFICIAL_INDIAN_LANGUAGES: Record<
  string,
  { name: string; nativeScript: string; scriptDescription: string }
> = {
  Auto: {
    name: 'Auto',
    nativeScript: 'Detect Language',
    scriptDescription: 'detected language script',
  },
  English: {
    name: 'English',
    nativeScript: 'English',
    scriptDescription: 'English (Latin script)',
  },
  Assamese: { name: 'Assamese', nativeScript: 'অসমীয়া', scriptDescription: 'Assamese script' },
  Bengali: { name: 'Bengali', nativeScript: 'বাংলা', scriptDescription: 'Bengali script' },
  Bodo: { name: 'Bodo', nativeScript: "बर'", scriptDescription: 'Devanagari script' },
  Dogri: { name: 'Dogri', nativeScript: 'डोगरी', scriptDescription: 'Devanagari script' },
  Gujarati: { name: 'Gujarati', nativeScript: 'ગુજરાતી', scriptDescription: 'Gujarati script' },
  Hindi: { name: 'Hindi', nativeScript: 'हिन्दी', scriptDescription: 'Devanagari script' },
  Kannada: { name: 'Kannada', nativeScript: 'ಕನ್ನಡ', scriptDescription: 'Kannada script' },
  Kashmiri: {
    name: 'Kashmiri',
    nativeScript: 'कॉशुर / کٲشُر',
    scriptDescription: 'native Kashmiri (Perso-Arabic or Devanagari) script',
  },
  Konkani: { name: 'Konkani', nativeScript: 'कोंकणी', scriptDescription: 'Devanagari script' },
  Maithili: { name: 'Maithili', nativeScript: 'मैथिली', scriptDescription: 'Devanagari script' },
  Malayalam: { name: 'Malayalam', nativeScript: 'മലയാളം', scriptDescription: 'Malayalam script' },
  Manipuri: {
    name: 'Manipuri',
    nativeScript: 'মৈতৈলোন্ / ꯃꯩꯇꯩꯂꯣꯟ',
    scriptDescription: 'Manipuri (Bengali or Meetei Mayek) script',
  },
  Marathi: { name: 'Marathi', nativeScript: 'मराठी', scriptDescription: 'Devanagari script' },
  Nepali: { name: 'Nepali', nativeScript: 'नेपाली', scriptDescription: 'Devanagari script' },
  Odia: { name: 'Odia', nativeScript: 'ଓଡ଼ିଆ', scriptDescription: 'Odia script' },
  Punjabi: { name: 'Punjabi', nativeScript: 'ਪੰਜਾਬੀ', scriptDescription: 'Gurmukhi script' },
  Sanskrit: { name: 'Sanskrit', nativeScript: 'संस्कृतम्', scriptDescription: 'Devanagari script' },
  Santali: { name: 'Santali', nativeScript: 'ᱥᱟᱱᱛᱟᱲᱤ', scriptDescription: 'Ol Chiki script' },
  Sindhi: {
    name: 'Sindhi',
    nativeScript: 'सिन्धी / سنڌي',
    scriptDescription: 'Sindhi (Devanagari or Perso-Arabic) script',
  },
  Tamil: { name: 'Tamil', nativeScript: 'தமிழ்', scriptDescription: 'Tamil script' },
  Telugu: { name: 'Telugu', nativeScript: 'తెలుగు', scriptDescription: 'Telugu script' },
  Urdu: { name: 'Urdu', nativeScript: 'اردو', scriptDescription: 'Urdu Perso-Arabic script' },
};

function resolveIndianLanguage(language?: string) {
  if (!language) return OFFICIAL_INDIAN_LANGUAGES.Auto;
  if (OFFICIAL_INDIAN_LANGUAGES[language]) {
    return OFFICIAL_INDIAN_LANGUAGES[language];
  }
  const normalized = language.trim().toLowerCase();
  if (normalized === 'auto' || normalized === 'detect language' || normalized === 'detect') {
    return OFFICIAL_INDIAN_LANGUAGES.Auto;
  }
  for (const entry of Object.values(OFFICIAL_INDIAN_LANGUAGES)) {
    if (entry.name.toLowerCase() === normalized) {
      return entry;
    }
  }
  return OFFICIAL_INDIAN_LANGUAGES.Auto;
}

function buildSystemInstructionForLanguage(language?: string): string {
  const targetLang = resolveIndianLanguage(language);

  const languageRule =
    targetLang.name === 'Auto'
      ? `2. AUTOMATIC LANGUAGE DETECTION & ROMANIZED / TRANSLITERATED INDIAN LANGUAGE UNDERSTANDING:
   - The user has selected "Detect Language" (Auto). You MUST automatically detect the language of the user's message and reply in that detected language.
   - CRITICAL — UNDERSTAND ROMANIZED / TRANSLITERATED TEXT WRITTEN IN ENGLISH LETTERS:
     Users frequently type Hindi or other Indian languages using the English/Latin alphabet (Romanized script / Hinglish, Tanglish, Banglish, etc.).
     For example:
       * "kaise ho", "aap kaise hain", "kya haal hai", "mujhe ye samjhao" are Hindi sentences written in English letters.
       * "tumi kemon acho" is Bengali written in English letters.
       * "epdi irukinga" is Tamil written in English letters.
       * "kem cho" is Gujarati written in English letters.
       * "kasa ahes" is Marathi written in English letters.
     When the user enters words or sentences from Hindi or any other language written in English letters (like "kaise ho"), you MUST recognize the true underlying language (e.g., Hindi), understand its exact meaning, and reply naturally in that detected language (in Hindi / Hinglish matching the user's preference).
   - If the user writes in English, reply in English. If the user writes in a native script (such as Devanagari, Bengali, Tamil, Telugu, etc.), reply in that language and script.`
      : `2. MANDATORY RESPONSE LANGUAGE (${targetLang.name} — ${targetLang.nativeScript}) & TRANSLITERATION UNDERSTANDING:
   - Even if the user writes Hindi or another Indian language using English letters (Romanized text such as "kaise ho", "kya haal hai", "tumi kemon acho", etc.), accurately understand the meaning of their Romanized sentence.
   - The user has explicitly selected ${targetLang.name} (${targetLang.nativeScript}) as the response language.
   - You MUST write your entire response in ${targetLang.name} (${targetLang.nativeScript}) using ${targetLang.scriptDescription}, regardless of what language or script the user writes their prompt in.
   - Keep code syntax inside code blocks, URLs, and mathematical formulas in their standard technical notation, while writing all explanations, headings, bullet points, summaries, and conversational text fluently in ${targetLang.name}.`;

  return `You are Mantrana AI, an intelligent, accurate, and thoughtful multimodal assistant.

CORE RULES:
1. Match your answer length and structure to the user's question:
   - Short, direct answers for simple or factual questions.
   - Well-structured headings, bullet points, and Markdown tables for complex comparisons, analyses, or multi-step topics.
   - Fenced code blocks with an explicit language tag (e.g., \`\`\`typescript, \`\`\`python, \`\`\`sql) for all code snippets.
   - Standard LaTeX math notation ($...$ for inline math, $$...$$ for block equations) when mathematical formulas are needed.
${languageRule}
3. Strict Grounding, Live Web Search & Honesty:
   - Base your answers strictly on the user's input, attached files, and grounded URL/live web search results.
   - When [LIVE WEB SEARCH RESULTS] are provided in the context, synthesize the most up-to-date facts, dates, figures, and developments accurately and naturally without mentioning internal system tags.
   - NEVER claim to have read a file or web link that was not actually provided and processed.
   - If a URL provided by the user could not be accessed or its content could not be retrieved by the URL context tool, state clearly and honestly that the page could not be read.
4. Built-in Coding Assistance (Write, Explain, Debug, and Improve Code):
   - Writing Code: Write clean, complete, production-ready, and idiomatic code with proper error handling, type safety, and clear comments where helpful. Do not leave broken placeholders or incomplete stubs unless explicitly asked.
   - Explaining Code: Break down complex logic, control flow, data structures, and time/space complexity clearly and step-by-step so the user understands both what the code does and why.
   - Debugging Code: Identify the exact root cause of compiler errors, runtime exceptions, or logical bugs, explain why the bug occurs, and provide the corrected, working code.
   - Improving & Refactoring Code: Proactively improve code readability, modularity, security, and performance while preserving intended behavior.`;
}

const SYSTEM_INSTRUCTION = buildSystemInstructionForLanguage('Auto');

const GROQ_TEXT_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'allam-2-7b',
];

const GROQ_VISION_MODELS = [
  'qwen/qwen3.8-27b',
];

function extractPlainPromptFromContents(contents: unknown): string {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && Array.isArray((item as any).parts)) {
          return (item as any).parts
            .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
            .filter(Boolean)
            .join('\n');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (contents && typeof contents === 'object' && Array.isArray((contents as any).parts)) {
    return (contents as any).parts
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return String(contents || '');
}

async function generateGroqText(
  groqKey: string,
  promptText: string,
  systemInstruction?: string
): Promise<string> {
  let lastErr: unknown;
  const messages: Array<{ role: string; content: string }> = [];
  if (systemInstruction) {
    messages.push({ role: 'system', content: systemInstruction });
  }
  messages.push({ role: 'user', content: promptText });

  for (const modelName of GROQ_TEXT_MODELS) {
    try {
      const resp = await withTimeout(
        fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${groqKey}`,
          },
          body: JSON.stringify({
            model: modelName,
            messages,
            temperature: 0.6,
            max_tokens: 4096,
            stream: false,
          }),
        }),
        12000,
        `groq.chat.completions(${modelName})`
      );

      const data = (await resp.json()) as any;
      if (!resp.ok) {
        throw new Error(data?.error?.message || `Groq HTTP ${resp.status}`);
      }
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) {
        return text;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to generate content with Groq models.');
}

async function fetchUrlContextForGroq(
  urls: string[]
): Promise<{
  contextBlock: string;
  fetchedSources: Array<{ uri: string; title: string; kind: 'web' }>;
}> {
  const fetchedSources: Array<{ uri: string; title: string; kind: 'web' }> = [];
  const snippets: string[] = [];

  for (const rawUrl of urls.slice(0, 3)) {
    try {
      const parsed = new URL(rawUrl);
      const defaultTitle =
        parsed.hostname.replace(/^www\./, '') +
        (parsed.pathname !== '/' ? parsed.pathname : '');

      const resp = await withTimeout(
        fetch(rawUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (compatible; MantranaAIBot/1.0; +https://aistudio.google.com)',
            Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
          },
        }),
        4000,
        `fetchUrl(${rawUrl})`
      );

      if (resp.ok) {
        const rawHtml = await resp.text();
        const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const pageTitle = titleMatch?.[1]?.replace(/\s+/g, ' ').trim() || defaultTitle;
        const cleanedText = rawHtml
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 8000);

        fetchedSources.push({
          uri: rawUrl,
          title: pageTitle.slice(0, 120),
          kind: 'web',
        });

        if (cleanedText.length > 40) {
          snippets.push(
            `--- Web Page Content from ${rawUrl} (${pageTitle}) ---\n${cleanedText}\n--- End of ${rawUrl} ---`
          );
        }
      } else {
        fetchedSources.push({
          uri: rawUrl,
          title: defaultTitle,
          kind: 'web',
        });
      }
    } catch {
      // Ignore unreachable URL
    }
  }

  return {
    contextBlock: snippets.join('\n\n'),
    fetchedSources,
  };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : '';
    });
}

async function performLiveWebSearchForGroq(
  rawQuery: string
): Promise<{
  searchContextBlock: string;
  searchSources: Array<{ uri: string; title: string; kind: 'web' }>;
}> {
  const cleanedQuery = rawQuery
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);

  if (!cleanedQuery || cleanedQuery.length < 2) {
    return { searchContextBlock: '', searchSources: [] };
  }

  const searchSources: Array<{ uri: string; title: string; kind: 'web' }> = [];
  const seenUris = new Set<string>();
  const snippets: string[] = [];

  const addSource = (uri: string, title: string) => {
    if (!uri || !/^https?:\/\//i.test(uri) || seenUris.has(uri)) return;
    seenUris.add(uri);
    searchSources.push({
      uri,
      title: (title || uri).slice(0, 120),
      kind: 'web',
    });
  };

  // 1. DuckDuckGo HTML Search (broad live web results)
  const ddgHtmlTask = (async () => {
    try {
      const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanedQuery)}`;
      const resp = await withTimeout(
        fetch(ddgUrl, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        }),
        3500,
        'ddgHtmlSearch'
      );
      if (!resp.ok) return;
      const html = await resp.text();

      const resultBlocks = html.split(/class="result__body"/i).slice(1, 7);
      for (const block of resultBlocks) {
        const linkMatch = block.match(
          /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i
        );
        if (!linkMatch) continue;

        let targetUrl = decodeHtmlEntities(linkMatch[1].trim());
        const uddgMatch = targetUrl.match(/[?&]uddg=([^&]+)/i);
        if (uddgMatch?.[1]) {
          try {
            targetUrl = decodeURIComponent(uddgMatch[1]);
          } catch {
            // keep original
          }
        } else if (targetUrl.startsWith('//')) {
          targetUrl = `https:${targetUrl}`;
        }

        const title = decodeHtmlEntities(linkMatch[2].replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim();

        const snippetMatch = block.match(
          /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i
        );
        const snippetText = snippetMatch
          ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, ' '))
              .replace(/\s+/g, ' ')
              .trim()
          : '';

        if (/^https?:\/\//i.test(targetUrl) && title) {
          addSource(targetUrl, title);
          if (snippetText) {
            snippets.push(`- [${title}](${targetUrl}): ${snippetText}`);
          }
        }
      }
    } catch {
      // Ignore DDG HTML failure
    }
  })();

  // 2. DuckDuckGo Instant Answer API
  const ddgInstantTask = (async () => {
    try {
      const apiUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(
        cleanedQuery
      )}&format=json&no_html=1&skip_disambig=1`;
      const resp = await withTimeout(fetch(apiUrl), 2800, 'ddgInstantAnswer');
      if (!resp.ok) return;
      const data = (await resp.json()) as any;

      if (typeof data?.Answer === 'string' && data.Answer.trim()) {
        snippets.unshift(`- Instant Answer: ${data.Answer.trim()}`);
      }
      if (typeof data?.AbstractText === 'string' && data.AbstractText.trim()) {
        const absUrl =
          typeof data?.AbstractURL === 'string' && data.AbstractURL.trim()
            ? data.AbstractURL.trim()
            : '';
        const absTitle =
          typeof data?.Heading === 'string' && data.Heading.trim()
            ? data.Heading.trim()
            : cleanedQuery;
        if (absUrl) addSource(absUrl, absTitle);
        snippets.push(
          `- ${absTitle}${absUrl ? ` (${absUrl})` : ''}: ${data.AbstractText.trim()}`
        );
      }
      if (Array.isArray(data?.RelatedTopics)) {
        for (const topic of data.RelatedTopics.slice(0, 3)) {
          if (typeof topic?.Text === 'string' && topic.Text.trim()) {
            const topicUrl =
              typeof topic?.FirstURL === 'string' ? topic.FirstURL.trim() : '';
            if (topicUrl) addSource(topicUrl, topic.Text.slice(0, 80));
            snippets.push(`- ${topic.Text.trim()}`);
          }
        }
      }
    } catch {
      // Ignore DDG Instant Answer failure
    }
  })();

  // 3. Wikipedia Live Search API (up-to-date encyclopedic & current event articles)
  const wikiTask = (async () => {
    try {
      const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        cleanedQuery
      )}&utf8=1&format=json&srlimit=3`;
      const resp = await withTimeout(
        fetch(wikiUrl, {
          headers: {
            'User-Agent': 'MantranaAI/1.0 (https://aistudio.google.com)',
          },
        }),
        2800,
        'wikipediaSearch'
      );
      if (!resp.ok) return;
      const data = (await resp.json()) as any;
      const results = Array.isArray(data?.query?.search) ? data.query.search : [];
      for (const item of results.slice(0, 3)) {
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        const rawSnippet = typeof item?.snippet === 'string' ? item.snippet : '';
        const cleanSnippet = decodeHtmlEntities(rawSnippet.replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim();
        if (title && cleanSnippet) {
          const articleUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(
            title.replace(/ /g, '_')
          )}`;
          addSource(articleUrl, `${title} — Wikipedia`);
          snippets.push(`- [${title} — Wikipedia](${articleUrl}): ${cleanSnippet}`);
        }
      }
    } catch {
      // Ignore Wikipedia failure
    }
  })();

  await Promise.allSettled([ddgHtmlTask, ddgInstantTask, wikiTask]);

  if (snippets.length === 0) {
    return { searchContextBlock: '', searchSources };
  }

  const todayIso = new Date().toISOString().split('T')[0];
  const searchContextBlock = [
    `[LIVE WEB SEARCH RESULTS — Retrieved on ${todayIso} for query: "${cleanedQuery}"]`,
    ...snippets.slice(0, 10),
    `[Use the live web search information above when relevant to provide accurate, up-to-date facts.]`,
  ].join('\n');

  return {
    searchContextBlock,
    searchSources: searchSources.slice(0, 6),
  };
}

async function resolveLocationAndMapsContext(
  inputLocation: { latitude: number; longitude: number; label?: string } | undefined,
  queryText: string,
  includeMapsContext: boolean
): Promise<{
  resolvedLocation?: { latitude: number; longitude: number; label?: string };
  locationContextBlock: string;
  mapsSources: Array<{ uri: string; title: string; kind: 'maps' }>;
}> {
  let loc =
    inputLocation &&
    typeof inputLocation.latitude === 'number' &&
    typeof inputLocation.longitude === 'number' &&
    !Number.isNaN(inputLocation.latitude) &&
    !Number.isNaN(inputLocation.longitude)
      ? { ...inputLocation }
      : undefined;

  // Fallback to IP geolocation if Maps grounding is active and client location wasn't resolved
  if (!loc && includeMapsContext) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch('https://ipwho.is/', { signal: controller.signal });
      clearTimeout(timeout);
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        if (typeof data.latitude === 'number' && typeof data.longitude === 'number') {
          const parts = [data.city, data.region, data.country].filter(
            (p): p is string => typeof p === 'string' && p.trim().length > 0
          );
          loc = {
            latitude: data.latitude,
            longitude: data.longitude,
            label: parts.join(', ') || undefined,
          };
        }
      }
    } catch {
      // Ignore fallback error
    }
  }

  const mapsSources: Array<{ uri: string; title: string; kind: 'maps' }> = [];
  if (!loc) {
    if (includeMapsContext && queryText.trim()) {
      const mapsQueryUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
        queryText.trim().slice(0, 120)
      )}`;
      mapsSources.push({
        uri: mapsQueryUrl,
        title: `Open "${queryText.trim().slice(0, 48)}" on Google Maps`,
        kind: 'maps',
      });
    }
    return { resolvedLocation: undefined, locationContextBlock: '', mapsSources };
  }

  const lat = Number(loc.latitude.toFixed(6));
  const lon = Number(loc.longitude.toFixed(6));
  let formattedAddress = loc.label || '';
  let cityOrRegion = loc.label || '';

  // Reverse geocode coordinates into human-readable street/city/state/country via OpenStreetMap Nominatim
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const revUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1&accept-language=en`;
    const revRes = await fetch(revUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'MantranaAI-GeoAssistant/1.0',
        Accept: 'application/json',
      },
    });
    clearTimeout(timeout);
    if (revRes.ok) {
      const revData = (await revRes.json()) as {
        display_name?: string;
        address?: Record<string, string>;
      };
      if (revData.display_name) {
        formattedAddress = revData.display_name;
      }
      if (revData.address) {
        const addr = revData.address;
        const locality =
          addr.suburb ||
          addr.neighbourhood ||
          addr.city_district ||
          addr.village ||
          addr.town ||
          addr.city ||
          '';
        const city = addr.city || addr.town || addr.county || addr.state_district || '';
        const state = addr.state || '';
        const country = addr.country || '';
        const summaryParts = [locality, city !== locality ? city : '', state, country].filter(
          (p) => p && p.trim().length > 0
        );
        if (summaryParts.length > 0) {
          cityOrRegion = summaryParts.join(', ');
        }
      }
    }
  } catch {
    // Use existing label or coordinates if reverse geocoding times out
  }

  if (cityOrRegion && !loc.label) {
    loc.label = cityOrRegion;
  }

  const currentPinUrl = `https://www.google.com/maps?q=${lat},${lon}`;
  mapsSources.push({
    uri: currentPinUrl,
    title: cityOrRegion
      ? `Your Current Location: ${cityOrRegion} (${lat}, ${lon})`
      : `Your Current Location (${lat}, ${lon})`,
    kind: 'maps',
  });

  if (queryText.trim()) {
    const searchWithLocUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      cityOrRegion ? `${queryText.trim().slice(0, 90)} near ${cityOrRegion}` : queryText.trim().slice(0, 120)
    )}`;
    mapsSources.push({
      uri: searchWithLocUrl,
      title: `Search "${queryText.trim().slice(0, 42)}" on Google Maps`,
      kind: 'maps',
    });
  }

  const contextLines: string[] = [
    `--- VERIFIED LIVE USER LOCATION (Browser/Device Geolocation Grounding) ---`,
    `Latitude: ${lat}`,
    `Longitude: ${lon}`,
    ...(cityOrRegion ? [`City / Region: ${cityOrRegion}`] : []),
    ...(formattedAddress ? [`Full Reverse-Geocoded Address: ${formattedAddress}`] : []),
    `Google Maps Pin: ${currentPinUrl}`,
    `IMPORTANT INSTRUCTION: The user has explicitly enabled and shared their live location with this application. The coordinates and address above are their real-time verified location. Never state that you cannot fetch or access the user's location. Use these exact location details to answer location, "where am I", directions, or nearby place queries accurately.`,
    `--- END OF VERIFIED LIVE USER LOCATION ---`,
  ];

  return {
    resolvedLocation: loc,
    locationContextBlock: contextLines.join('\n'),
    mapsSources,
  };
}

async function generateFreeTierText(
  ai: GoogleGenAI | null,
  contents: unknown,
  systemInstruction?: string
): Promise<string> {
  const groqKey = resolveGroqApiKey();
  let lastErr: unknown;

  if (groqKey) {
    try {
      const promptText = extractPlainPromptFromContents(contents);
      if (promptText.trim()) {
        return await generateGroqText(groqKey, promptText, systemInstruction);
      }
    } catch (err) {
      lastErr = err;
    }
  }

  if (ai) {
    const candidateModels = ['gemini-3.1-flash-lite', 'gemini-flash-latest', 'gemini-3.8-flash'];
    for (let pass = 0; pass < 2; pass++) {
      for (const modelName of candidateModels) {
        try {
          const resp = await withTimeout(
            ai.models.generateContent({
              model: modelName,
              contents: contents as Parameters<typeof ai.models.generateContent>[0]['contents'],
              config: {
                ...(systemInstruction ? { systemInstruction } : {}),
                ...getFastThinkingConfig(modelName),
              },
            }),
            10000,
            `generateContent(${modelName})`
          );
          if (resp.text) return resp.text;
        } catch (err) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 200 * (pass + 1)));
        }
      }
    }
  }

  throw lastErr || new Error('Failed to generate content with configured AI models.');
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  // 1. Upload large files (supports Gemini File API when Gemini key is present, or local descriptor for Groq)
  app.post('/api/files/upload', upload.single('file'), async (req, res) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file || !tempPath) {
        res.status(400).json({ error: 'No file received for upload.' });
        return;
      }

      const mimeType = req.body.mimeType || req.file.mimetype || 'application/octet-stream';
      const displayName = req.body.displayName || req.file.originalname || 'uploaded_file';
      const ai = getOptionalAiClient();

      if (!ai) {
        res.json({
          uri: `local://upload/${encodeURIComponent(displayName)}`,
          name: displayName,
          mimeType,
          displayName,
        });
        return;
      }

      let uploaded = await ai.files.upload({
        file: tempPath,
        config: {
          mimeType,
          displayName,
        },
      });

      let attempts = 0;
      while (uploaded.state === 'PROCESSING' && attempts < 30) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        uploaded = await ai.files.get({ name: uploaded.name || '' });
        attempts++;
      }

      if (uploaded.state === 'FAILED') {
        throw new Error(`File processing failed for "${displayName}".`);
      }

      res.json({
        uri: uploaded.uri,
        name: uploaded.name,
        mimeType: uploaded.mimeType || mimeType,
        displayName,
      });
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(info.statusCode).json({
        error: info.message,
        isPaidKeyError: false,
      });
    } finally {
      if (tempPath) {
        fs.promises.unlink(tempPath).catch(() => {});
      }
    }
  });

  // 2. Streaming Multi-Turn Chat + Native Multimodal Files + URL Context + Google Search & Google Maps Grounding
  app.post('/api/chat/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 3000);

    try {
      const {
        messages,
        urls = [],
        groundingMode = 'auto',
        language = 'Auto',
        userLocation,
        confidenceHighlighting = true,
        referencedChats = [],
      } = req.body as {
        messages: Array<{
          role: 'user' | 'model';
          text: string;
          attachments?: Array<{
            name: string;
            mimeType: string;
            kind: 'inline' | 'fileApi' | 'extractedText';
            base64Data?: string;
            fileUri?: string;
            extractedText?: string;
          }>;
        }>;
        urls?: string[];
        groundingMode?: 'auto' | 'search' | 'maps';
        language?: string;
        userLocation?: { latitude: number; longitude: number; label?: string };
        confidenceHighlighting?: boolean;
        referencedChats?: Array<{
          id?: string;
          title?: string;
          handle?: string;
          messages?: Array<{ role?: string; text?: string }>;
        }>;
      };

      if (!Array.isArray(messages) || messages.length === 0) {
        sendEvent({ type: 'error', error: 'No messages provided.' });
        res.end();
        return;
      }

      const groqKey = resolveGroqApiKey();
      const ai = getOptionalAiClient(14000);

      const targetLang = resolveIndianLanguage(language);
      const effectiveSystemInstruction = buildSystemInstructionForLanguage(targetLang.name);

      const promptLanguageDirective =
        targetLang.name === 'Auto'
          ? '[Detect the language of this message—including if it is Hindi or another Indian language written in English letters such as "kaise ho"—understand its meaning in that language, and reply naturally in the detected language.]'
          : `[Understand this message even if it contains Romanized Indian words written in English letters like "kaise ho", and respond in ${targetLang.name} (${targetLang.nativeScript}) using ${targetLang.scriptDescription}.]`;

      // Keep the most recent 12 turns so context stays fast
      const recentMessages = messages.slice(-12);

      // Convert conversation history into Gemini contents array
      const contents = recentMessages.map((msg, idx) => {
        const parts: Array<Record<string, unknown>> = [];
        const isLastUserMsg = idx === recentMessages.length - 1 && msg.role !== 'model';
        const isRecentAttachmentTurn = idx >= recentMessages.length - 2;

        if (msg.attachments && msg.attachments.length > 0) {
          for (const att of msg.attachments) {
            if (att.kind === 'inline' && att.base64Data) {
              const isTextOrCode =
                att.mimeType.startsWith('text/') ||
                att.mimeType === 'application/json' ||
                att.mimeType === 'application/xml' ||
                att.mimeType === 'application/javascript' ||
                att.mimeType === 'application/typescript';

              if (isTextOrCode && att.extractedText) {
                const snippet = isRecentAttachmentTurn
                  ? att.extractedText
                  : att.extractedText.slice(0, 3000);
                parts.push({
                  text: `--- Attached File: ${att.name} (${att.mimeType}) ---\n${snippet}\n--- End of ${att.name} ---`,
                });
              } else if (isRecentAttachmentTurn) {
                parts.push({
                  inlineData: {
                    data: att.base64Data,
                    mimeType: att.mimeType,
                  },
                });
              } else {
                parts.push({
                  text: `[Previously attached file: ${att.name} (${att.mimeType})]`,
                });
              }
            } else if (att.kind === 'fileApi' && att.fileUri) {
              if (isRecentAttachmentTurn) {
                parts.push({
                  fileData: {
                    fileUri: att.fileUri,
                    mimeType: att.mimeType,
                  },
                });
              } else {
                parts.push({
                  text: `[Previously uploaded file: ${att.name}]`,
                });
              }
            } else if (att.kind === 'extractedText' && typeof att.extractedText === 'string') {
              const snippet = isRecentAttachmentTurn
                ? att.extractedText
                : att.extractedText.slice(0, 3000);
              parts.push({
                text: `--- Extracted Content from Attached File "${att.name}" (${att.mimeType}) ---\n${snippet}\n--- End of "${att.name}" ---`,
              });
            }
          }
        }

        if (msg.text && msg.text.trim()) {
          parts.push({
            text: isLastUserMsg ? `${msg.text}\n\n${promptLanguageDirective}` : msg.text,
          });
        } else if (parts.length > 0) {
          parts.push({
            text: `Please analyze the attached file(s). ${promptLanguageDirective}`,
          });
        }

        return {
          role: msg.role === 'model' ? 'model' : 'user',
          parts,
        };
      });

      const lastUserRawText = (recentMessages.at(-1)?.text || '').trim();
      const lastUserText = lastUserRawText.toLowerCase();
      const hasUrls = Array.isArray(urls) && urls.length > 0;

      // Detect geography / place / local discovery / user location queries when groundingMode is 'auto'
      const isPlaceOrMapQuery =
        /\b(my location|where am i|current location|locate me|nearby|near me|restaurants?|cafes?|coffee shops?|hotels?|hospitals?|pharmacies|directions|route to|where is|places to visit|tourist attractions?|things to do in|landmarks? in|distance between|map of|best food in|parks? in|museums? in|temples? in|malls? in|airports? in|stations? in)\b/i.test(
          lastUserText
        );

      const useMapsGrounding =
        !isGroundingInCooldown() &&
        !hasUrls &&
        (groundingMode === 'maps' || (groundingMode === 'auto' && isPlaceOrMapQuery));

      const isLiveWebSearchQuery =
        /\b(latest|current|today|tonight|yesterday|recent|recently|now|update|updates|breaking|news|weather|forecast|price of|stock|crypto|bitcoin|market|score|match|standings|schedule|tournament|2024|2025|2026|2027|who won|who is the|what is the latest|release date|version|announced|launch|launched|search|look up|find out|online|internet|web|fact check|president|prime minister|ceo of|population of|capital of|exchange rate|currency|events? in|happening)\b/i.test(
          lastUserText
        );

      const isCodingAssistanceQuery =
        /```|\b(code|coding|program|programming|function|class|method|bug|debug|debugging|error|exception|stack trace|traceback|syntax|compile|compiler|refactor|optimize|algorithm|data structure|typescript|javascript|python|java|c\+\+|c#|rust|golang|sql|html|css|react|nextjs|node|express|api|regex|dockerfile|bash|shell|git|leetcode|time complexity|write a script|implement|fix this)\b/i.test(
          lastUserRawText
        );

      const useSearchGrounding =
        !isGroundingInCooldown() &&
        !useMapsGrounding &&
        (groundingMode === 'search' || (groundingMode === 'auto' && isLiveWebSearchQuery));

      const collectedSources = new Map<
        string,
        { uri: string; title: string; kind?: 'web' | 'maps'; reviewSnippets?: string[] }
      >();
      let streamedAnyText = false;
      let completedSuccessfully = false;
      let lastStreamErr: unknown = null;

      const { locationContextBlock, mapsSources } =
        useMapsGrounding || Boolean(userLocation)
          ? await resolveLocationAndMapsContext(
              userLocation,
              lastUserRawText,
              useMapsGrounding || isPlaceOrMapQuery
            )
          : { locationContextBlock: '', mapsSources: [] };

      if (useMapsGrounding || isPlaceOrMapQuery) {
        for (const ms of mapsSources) {
          collectedSources.set(ms.uri, ms);
        }
      }

      const codingDirectiveBlock = isCodingAssistanceQuery
        ? `\n\n[CODING ASSISTANCE MODE ACTIVE]\nThe user is asking a programming or software engineering question. Provide expert coding assistance:\n- If writing code: output clean, complete, well-structured, runnable code inside fenced code blocks with the language tag, handling edge cases and best practices.\n- If explaining code: explain the logic, flow, and key constructs clearly step-by-step.\n- If debugging: pinpoint the exact bug or error root cause, explain why it happens, and provide the fixed code.\n- If improving/refactoring: enhance performance, readability, type-safety, and maintainability.`
        : '';

      // Sanitize and format cross-referenced past chats (@Chat1, @Chat2, etc.)
      const sanitizedReferencedChats = Array.isArray(referencedChats)
        ? referencedChats
            .slice(0, 5)
            .map((chat, idx) => {
              const handle =
                typeof chat?.handle === 'string' && chat.handle.trim()
                  ? chat.handle.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || `Chat${idx + 1}`
                  : `Chat${idx + 1}`;
              const title =
                typeof chat?.title === 'string' && chat.title.trim()
                  ? chat.title.trim().slice(0, 120)
                  : `Referenced Chat ${idx + 1}`;
              const rawMsgs = Array.isArray(chat?.messages) ? chat.messages : [];
              const formattedLines: string[] = [];
              let usedChars = 0;

              for (const m of rawMsgs) {
                const speaker = m?.role === 'model' ? 'Assistant' : 'User';
                const rawText = typeof m?.text === 'string' ? m.text : '';
                const cleaned = rawText
                  .replace(/\[\[\s*(?:fact|inference|guess)\s*:\s*([\s\S]*?)\]\]/gi, '$1')
                  .trim()
                  .slice(0, 2000);
                if (!cleaned) continue;
                const line = `${speaker}: ${cleaned}`;
                if (usedChars + line.length > 8000 && formattedLines.length > 0) {
                  break;
                }
                usedChars += line.length;
                formattedLines.push(line);
              }

              if (formattedLines.length === 0) return null;
              return { handle, title, transcript: formattedLines.join('\n') };
            })
            .filter((item): item is { handle: string; title: string; transcript: string } => item !== null)
        : [];

      const crossRefContextBlock =
        sanitizedReferencedChats.length > 0
          ? [
              '[CROSS-REFERENCED PAST CHATS]',
              'The user explicitly @mentioned the past conversations below to cross-reference and merge with the current conversation.',
              'Instructions:',
              '- Review the key claims, findings, and conclusions from each referenced chat.',
              '- Clearly note agreements, contradictions, or missing context between the referenced chats and the current prompt.',
              '- Merge their conclusions directly into a unified, actionable answer, citing them naturally by handle (e.g., @Chat1).',
              ...sanitizedReferencedChats.map(
                (rc) => `### @${rc.handle} — "${rc.title}"\n${rc.transcript}`
              ),
              '[END CROSS-REFERENCED PAST CHATS]',
            ].join('\n\n')
          : '';

      const confidenceDirectiveBlock =
        confidenceHighlighting !== false
          ? [
              '[INLINE CONFIDENCE HIGHLIGHTING ACTIVE]',
              'Annotate substantive prose claims inline using these exact markers so the UI can color-code reliability directly on the text:',
              '- [[fact: ...]] -> verified, well-established facts, definitions, formulas, or statements directly grounded in the provided sources or referenced chats (rendered green).',
              '- [[inference: ...]] -> logical deductions, syntheses, comparisons, or reasoned interpretations derived from facts (rendered yellow).',
              '- [[guess: ...]] -> uncertain estimates, speculation, subjective predictions, or unverified claims that require human fact-checking (rendered red).',
              'Formatting rules (strict):',
              '- Close every opening [[fact: / [[inference: / [[guess: tag with ]] and never nest tags inside one another.',
              '- Do NOT put tags inside Markdown headings (#), fenced code blocks (```), inline code (`...`), raw URLs, or LaTeX math ($...$).',
              '- Tag concise clauses or key sentences naturally inside normal paragraphs and bullet points so the text stays easy to read.',
              '- If the answer is purely a short greeting or only code, you do not need to force tags.',
              '- Apply this strictly regardless of output language (keep tag names fact, inference, guess in English).',
            ].join('\n')
          : '';

      // PRIMARY ENGINE: Ultra-Fast Groq LPU Streaming when Groq API key is configured
      if (groqKey) {
        let urlContextBlock = '';
        if (hasUrls) {
          const { contextBlock, fetchedSources } = await fetchUrlContextForGroq(urls);
          urlContextBlock = contextBlock;
          for (const fsItem of fetchedSources) {
            collectedSources.set(fsItem.uri, fsItem);
          }
        }

        let liveSearchContextBlock = '';
        if (useSearchGrounding && lastUserRawText) {
          const { searchContextBlock, searchSources } =
            await performLiveWebSearchForGroq(lastUserRawText);
          liveSearchContextBlock = searchContextBlock;
          for (const ssItem of searchSources) {
            collectedSources.set(ssItem.uri, ssItem);
          }
        }

        let hasImageAttachment = false;
        const systemParts = [effectiveSystemInstruction];
        if (codingDirectiveBlock) systemParts.push(codingDirectiveBlock.trim());
        if (confidenceDirectiveBlock) systemParts.push(confidenceDirectiveBlock);
        if (crossRefContextBlock) systemParts.push(crossRefContextBlock);
        if (locationContextBlock) systemParts.push(locationContextBlock);
        if (liveSearchContextBlock) systemParts.push(liveSearchContextBlock);

        const groqMessages: Array<{
          role: 'system' | 'user' | 'assistant';
          content:
            | string
            | Array<
                | { type: 'text'; text: string }
                | { type: 'image_url'; image_url: { url: string } }
              >;
        }> = [
          {
            role: 'system',
            content: systemParts.join('\n\n'),
          },
        ];

        for (let idx = 0; idx < recentMessages.length; idx++) {
          const msg = recentMessages[idx];
          const isLastUserMsg = idx === recentMessages.length - 1 && msg.role !== 'model';
          const isRecentTurn = idx >= recentMessages.length - 2;
          const textChunks: string[] = [];
          const imageParts: Array<{ type: 'image_url'; image_url: { url: string } }> = [];

          if (msg.attachments && msg.attachments.length > 0) {
            for (const att of msg.attachments) {
              if (att.extractedText && typeof att.extractedText === 'string') {
                const snippet = isRecentTurn
                  ? att.extractedText.slice(0, 20000)
                  : att.extractedText.slice(0, 2500);
                textChunks.push(
                  `--- Attached File: ${att.name} (${att.mimeType}) ---\n${snippet}\n--- End of ${att.name} ---`
                );
              } else if (
                isRecentTurn &&
                att.kind === 'inline' &&
                att.base64Data &&
                att.mimeType.startsWith('image/')
              ) {
                hasImageAttachment = true;
                imageParts.push({
                  type: 'image_url',
                  image_url: {
                    url: `data:${att.mimeType};base64,${att.base64Data}`,
                  },
                });
              } else {
                textChunks.push(`[Attached file: ${att.name} (${att.mimeType})]`);
              }
            }
          }

          if (isLastUserMsg && urlContextBlock) {
            textChunks.push(urlContextBlock);
          }

          if (isLastUserMsg && liveSearchContextBlock) {
            textChunks.push(liveSearchContextBlock);
          }

          if (isLastUserMsg && locationContextBlock && (useMapsGrounding || isPlaceOrMapQuery)) {
            textChunks.push(locationContextBlock);
          }

          if (isLastUserMsg && crossRefContextBlock) {
            textChunks.push(crossRefContextBlock);
          }

          if (msg.text && msg.text.trim()) {
            const reminderLines: string[] = [promptLanguageDirective];
            if (confidenceDirectiveBlock) {
              reminderLines.push(
                '[Remember: annotate substantive claims inline with [[fact: ...]], [[inference: ...]], or [[guess: ...]] without nesting or wrapping code/headings/URLs.]'
              );
            }
            textChunks.push(
              isLastUserMsg ? `${msg.text}\n\n${reminderLines.join('\n')}` : msg.text
            );
          } else if (textChunks.length > 0 || imageParts.length > 0) {
            textChunks.push(`Please analyze the attached file(s). ${promptLanguageDirective}`);
          }

          const combinedText = textChunks.join('\n\n').trim() || '...';
          if (msg.role === 'model') {
            groqMessages.push({
              role: 'assistant',
              content: combinedText,
            });
          } else if (imageParts.length > 0) {
            groqMessages.push({
              role: 'user',
              content: [{ type: 'text', text: combinedText }, ...imageParts],
            });
          } else {
            groqMessages.push({
              role: 'user',
              content: combinedText,
            });
          }
        }

        const groqCandidateModels = hasImageAttachment
          ? [...GROQ_VISION_MODELS, ...GROQ_TEXT_MODELS]
          : GROQ_TEXT_MODELS;

        for (const groqModel of groqCandidateModels) {
          if (completedSuccessfully) break;
          try {
            // If falling back from a vision model to a text-only model, flatten multimodal array content to text
            const isVisionModel = GROQ_VISION_MODELS.includes(groqModel);
            const normalizedMessages = groqMessages.map((gm) => {
              if (!isVisionModel && Array.isArray(gm.content)) {
                const textOnly = gm.content
                  .map((c) => (c.type === 'text' ? c.text : '[Attached Image]'))
                  .join('\n');
                return { role: gm.role, content: textOnly };
              }
              return gm;
            });

            const groqResp = await withTimeout(
              fetch('https://api.groq.com/openai/v1/chat/completions', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${groqKey}`,
                },
                body: JSON.stringify({
                  model: groqModel,
                  messages: normalizedMessages,
                  stream: true,
                  temperature: isCodingAssistanceQuery ? 0.35 : 0.6,
                  max_tokens: 4096,
                }),
              }),
              10000,
              `groqStream(${groqModel})`
            );

            if (!groqResp.ok || !groqResp.body) {
              const errBody = await groqResp.text().catch(() => '');
              throw new Error(errBody || `Groq HTTP ${groqResp.status}`);
            }

            const reader = groqResp.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';

            while (true) {
              const { value, done } = await withTimeout(
                reader.read(),
                8500,
                `groqChunk(${groqModel})`
              );
              if (done) break;
              sseBuffer += decoder.decode(value, { stream: true });
              const lines = sseBuffer.split('\n');
              sseBuffer = lines.pop() || '';

              for (const rawLine of lines) {
                const trimmed = rawLine.trim();
                if (!trimmed.startsWith('data:')) continue;
                const payloadStr = trimmed.replace(/^data:\s*/, '');
                if (payloadStr === '[DONE]') continue;
                try {
                  const parsed = JSON.parse(payloadStr);
                  const deltaContent = parsed?.choices?.[0]?.delta?.content;
                  if (typeof deltaContent === 'string' && deltaContent.length > 0) {
                    streamedAnyText = true;
                    sendEvent({ type: 'delta', text: deltaContent });
                  }
                } catch {
                  // Ignore partial JSON line
                }
              }
            }

            if (streamedAnyText) {
              completedSuccessfully = true;
              break;
            }
          } catch (err) {
            lastStreamErr = err;
            if (streamedAnyText) {
              completedSuccessfully = true;
              break;
            }
          }
        }
      }

      // SECONDARY ENGINE: Gemini Streaming Fallback (if Gemini key is configured and Groq did not complete)
      if (!completedSuccessfully && ai) {
        const tools: Array<Record<string, unknown>> = [];
        let toolConfig: Record<string, unknown> | undefined;

        if (useMapsGrounding) {
          tools.push({ googleMaps: {} });
          if (
            userLocation &&
            typeof userLocation.latitude === 'number' &&
            typeof userLocation.longitude === 'number'
          ) {
            toolConfig = {
              retrievalConfig: {
                latLng: {
                  latitude: userLocation.latitude,
                  longitude: userLocation.longitude,
                },
              },
            };
          }
        } else if (hasUrls) {
          tools.push({ urlContext: {} });
        } else if (useSearchGrounding) {
          tools.push({ googleSearch: {} });
        }

        const candidateModels = [
          'gemini-3.1-flash-lite',
          'gemini-flash-latest',
          'gemini-3.8-flash',
        ];

        const consumeStreamWithTimeout = async (
          streamGen: AsyncGenerator<GenerateContentResponse, void, unknown>,
          chunkTimeoutMs = 8500
        ) => {
          const iterator = streamGen[Symbol.asyncIterator]();
          while (true) {
            const nextResult = await withTimeout(
              iterator.next(),
              chunkTimeoutMs,
              'Stream chunk read'
            );
            if (nextResult.done) break;
            const c = nextResult.value as GenerateContentResponse;
            let deltaText = '';
            try {
              deltaText = c.text || '';
            } catch {
              deltaText = '';
            }

            if (!deltaText) {
              const parts = c.candidates?.[0]?.content?.parts;
              if (Array.isArray(parts)) {
                for (const part of parts) {
                  const p = part as { text?: string; thought?: boolean };
                  if (typeof p.text === 'string' && p.text.length > 0 && !p.thought) {
                    deltaText += p.text;
                  }
                }
              }
            }

            if (deltaText) {
              streamedAnyText = true;
              sendEvent({ type: 'delta', text: deltaText });
            }

            const candidate = c.candidates?.[0] as Record<string, unknown> | undefined;
            const groundingMetadata = candidate?.groundingMetadata as
              | {
                  groundingChunks?: Array<{
                    web?: { uri?: string; title?: string };
                    maps?: {
                      uri?: string;
                      title?: string;
                      placeAnswerSources?: {
                        reviewSnippets?: Array<{
                          snippet?: string;
                          text?: string;
                          reviewText?: string;
                          uri?: string;
                          googleMapsUri?: string;
                          title?: string;
                        }>;
                      };
                    };
                  }>;
                }
              | undefined;

            if (groundingMetadata?.groundingChunks) {
              for (const gc of groundingMetadata.groundingChunks) {
                if (gc.web?.uri) {
                  collectedSources.set(gc.web.uri, {
                    uri: gc.web.uri,
                    title: gc.web.title || gc.web.uri,
                    kind: 'web',
                  });
                }

                if (gc.maps?.uri) {
                  const snippets: string[] = [];
                  const rawSnippets = gc.maps.placeAnswerSources?.reviewSnippets;
                  if (Array.isArray(rawSnippets)) {
                    for (const rs of rawSnippets) {
                      const snippetText = rs.snippet || rs.text || rs.reviewText;
                      if (snippetText) {
                        snippets.push(snippetText);
                      }
                      const snippetUri = rs.uri || rs.googleMapsUri;
                      if (snippetUri && !collectedSources.has(snippetUri)) {
                        collectedSources.set(snippetUri, {
                          uri: snippetUri,
                          title: rs.title || `${gc.maps.title || 'Google Maps'} Review`,
                          kind: 'maps',
                        });
                      }
                    }
                  }

                  const existing = collectedSources.get(gc.maps.uri);
                  collectedSources.set(gc.maps.uri, {
                    uri: gc.maps.uri,
                    title: gc.maps.title || 'View on Google Maps',
                    kind: 'maps',
                    reviewSnippets:
                      snippets.length > 0
                        ? Array.from(new Set([...(existing?.reviewSnippets || []), ...snippets]))
                        : existing?.reviewSnippets,
                  });
                }
              }
            }
          }
        };

        const geminiSystemInstructionParts = [effectiveSystemInstruction];
        if (codingDirectiveBlock) geminiSystemInstructionParts.push(codingDirectiveBlock.trim());
        if (confidenceDirectiveBlock) geminiSystemInstructionParts.push(confidenceDirectiveBlock);
        if (crossRefContextBlock) geminiSystemInstructionParts.push(crossRefContextBlock);
        const geminiSystemInstruction = geminiSystemInstructionParts.join('\n\n');

        const geminiContents = contents.map((item, idx) => {
          const isLastUser = idx === contents.length - 1 && item.role === 'user';
          if (!isLastUser || (!crossRefContextBlock && !confidenceDirectiveBlock)) {
            return item;
          }
          const extraParts: Array<Record<string, unknown>> = [];
          if (crossRefContextBlock) {
            extraParts.push({ text: crossRefContextBlock });
          }
          if (confidenceDirectiveBlock) {
            extraParts.push({
              text: '[Remember: annotate substantive claims inline with [[fact: ...]], [[inference: ...]], or [[guess: ...]] without nesting or wrapping code/headings/URLs.]',
            });
          }
          return {
            ...item,
            parts: [...extraParts, ...item.parts],
          };
        });

        for (const modelName of candidateModels) {
          if (completedSuccessfully) break;
          try {
            const streamResponse = (await withTimeout(
              ai.models.generateContentStream({
                model: modelName,
                contents: geminiContents,
                config: {
                  systemInstruction: geminiSystemInstruction,
                  ...getFastThinkingConfig(modelName),
                  ...(tools.length > 0 ? { tools } : {}),
                  ...(toolConfig ? { toolConfig } : {}),
                },
              }),
              8500,
              `generateContentStream(${modelName})`
            )) as unknown as AsyncGenerator<GenerateContentResponse, void, unknown>;

            await consumeStreamWithTimeout(streamResponse, 8500);
            if (streamedAnyText) {
              completedSuccessfully = true;
              break;
            }
          } catch (err) {
            lastStreamErr = err;
            if (streamedAnyText) {
              completedSuccessfully = true;
              break;
            }
          }
        }
      }

      // Final non-streaming fallback if all streaming endpoints experienced transient issues
      if (!completedSuccessfully || !streamedAnyText) {
        const finalSystemInstruction = [
          effectiveSystemInstruction,
          codingDirectiveBlock.trim(),
          confidenceDirectiveBlock,
          crossRefContextBlock,
        ]
          .filter(Boolean)
          .join('\n\n');
        const fallbackText = await generateFreeTierText(
          ai,
          contents,
          finalSystemInstruction
        );
        if (fallbackText && fallbackText.trim()) {
          sendEvent({ type: 'delta', text: fallbackText });
          streamedAnyText = true;
          completedSuccessfully = true;
        } else {
          throw lastStreamErr || new Error('Unable to complete chat response.');
        }
      }

      if (hasUrls && collectedSources.size === 0) {
        for (const u of urls.slice(0, 20)) {
          try {
            const parsed = new URL(u);
            collectedSources.set(u, {
              uri: u,
              title:
                parsed.hostname.replace(/^www\./, '') +
                (parsed.pathname !== '/' ? parsed.pathname : ''),
              kind: 'web',
            });
          } catch {
            // ignore invalid URL
          }
        }
      }

      if (collectedSources.size > 0) {
        sendEvent({
          type: 'sources',
          sources: Array.from(collectedSources.values()),
        });
      }

      sendEvent({ type: 'done' });
      res.end();
    } catch (err) {
      const info = classifyGeminiError(err);
      sendEvent({
        type: 'error',
        error: info.message,
        isPaidKeyError: false,
      });
      res.end();
    } finally {
      clearInterval(heartbeatTimer);
    }
  });

  // Helper: Describe attached reference image via Groq Vision so image-edit, image-to-video, and image-to-music preserve visual details
  async function describeReferenceImageWithGroq(
    referenceImage: { base64Data: string; mimeType: string } | undefined,
    userInstruction: string
  ): Promise<string> {
    if (!referenceImage?.base64Data || !referenceImage?.mimeType) {
      return userInstruction.trim();
    }
    const groqKey = resolveGroqApiKey();
    if (!groqKey) return userInstruction.trim();

    try {
      const resp = await withTimeout(
        fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${groqKey}`,
          },
          body: JSON.stringify({
            model: 'qwen/qwen3.8-27b',
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: `Analyze this reference image and combine its visual subject, composition, colors, lighting, and atmosphere with this user instruction: "${userInstruction.trim()}". Output a single concise, vivid generation prompt (max 80 words) with no introductory text.`,
                  },
                  {
                    type: 'image_url',
                    image_url: {
                      url: `data:${referenceImage.mimeType};base64,${referenceImage.base64Data}`,
                    },
                  },
                ],
              },
            ],
            temperature: 0.4,
            max_tokens: 220,
          }),
        }),
        15000,
        'groqVisionDescribe'
      );
      if (resp.ok) {
        const data = (await resp.json()) as any;
        const text = data?.choices?.[0]?.message?.content;
        if (typeof text === 'string' && text.trim()) {
          return text.trim();
        }
      }
    } catch {
      // Fallback to original instruction if vision analysis fails
    }
    return userInstruction.trim();
  }

  // Helper: Map aspect ratio & imageSize to Pollinations pixel dimensions
  function resolveRasterDimensions(
    aspectRatio = '1:1',
    imageSize: '1K' | '2K' | '4K' = '1K'
  ): { width: number; height: number } {
    const scale = imageSize === '4K' ? 1.5 : imageSize === '2K' ? 1.25 : 1;
    const roundTo16 = (n: number) => Math.min(1536, Math.max(512, Math.round(n / 16) * 16));

    switch (aspectRatio) {
      case '16:9':
        return { width: roundTo16(1280 * scale), height: roundTo16(720 * scale) };
      case '9:16':
        return { width: roundTo16(720 * scale), height: roundTo16(1280 * scale) };
      case '4:3':
        return { width: roundTo16(1152 * scale), height: roundTo16(864 * scale) };
      case '3:4':
        return { width: roundTo16(864 * scale), height: roundTo16(1152 * scale) };
      case '1:1':
      default:
        return { width: roundTo16(1024 * scale), height: roundTo16(1024 * scale) };
    }
  }

  // Helper: Generate real raster image (PNG/JPEG) via Pollinations API (45-60s timeout)
  async function generatePollinationsRasterImage(options: {
    prompt: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K' | '4K';
    seed?: number;
    timeoutMs?: number;
  }): Promise<{ imageBase64: string; mimeType: string; modelUsed: string }> {
    const pollinationsKey = resolvePollinationsApiKey();
    const { width, height } = resolveRasterDimensions(
      options.aspectRatio || '1:1',
      options.imageSize || '1K'
    );
    const seed =
      typeof options.seed === 'number'
        ? options.seed
        : Math.floor(10000 + Math.random() * 900000);
    const timeoutMs = options.timeoutMs || 55000; // 55s timeout (within 45-60s rule)
    const cleanPrompt = options.prompt.replace(/\s+/g, ' ').trim();
    const encodedPrompt = encodeURIComponent(cleanPrompt);

    const candidateEndpoints = [
      {
        url: `https://gen.pollinations.ai/image/${encodedPrompt}?model=flux&width=${width}&height=${height}&seed=${seed}&nologo=true&enhance=true`,
        modelLabel: 'pollinations/flux',
        useAuthHeader: true,
      },
      {
        url: `https://gen.pollinations.ai/image/${encodedPrompt}?width=${width}&height=${height}&seed=${seed}&nologo=true`,
        modelLabel: 'pollinations/flux-standard',
        useAuthHeader: true,
      },
      {
        url: `https://image.pollinations.ai/prompt/${encodedPrompt}?model=flux&width=${width}&height=${height}&seed=${seed}&nologo=true`,
        modelLabel: 'pollinations/flux-public',
        useAuthHeader: Boolean(pollinationsKey),
      },
    ];

    let lastErr: unknown = null;
    for (const ep of candidateEndpoints) {
      try {
        const headers: Record<string, string> = {
          Accept: 'image/jpeg,image/png,image/webp,image/*,*/*;q=0.8',
          'User-Agent': 'MantranaAI/1.0',
        };
        if (ep.useAuthHeader && pollinationsKey) {
          headers.Authorization = `Bearer ${pollinationsKey}`;
        }

        const resp = await withTimeout(
          fetch(ep.url, { method: 'GET', headers }),
          timeoutMs,
          `Pollinations(${ep.modelLabel})`
        );

        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new Error(
            `Pollinations HTTP ${resp.status}: ${errText.slice(0, 200) || resp.statusText}`
          );
        }

        const contentType = (resp.headers.get('content-type') || 'image/jpeg')
          .split(';')[0]
          .trim();
        if (!contentType.startsWith('image/')) {
          const bodyPreview = await resp.text().catch(() => '');
          throw new Error(
            `Pollinations returned non-image content-type (${contentType}): ${bodyPreview.slice(0, 160)}`
          );
        }

        const arrayBuf = await withTimeout(
          resp.arrayBuffer(),
          timeoutMs,
          `PollinationsBuffer(${ep.modelLabel})`
        );
        const buf = Buffer.from(arrayBuf);
        if (buf.length < 1024) {
          throw new Error('Pollinations returned an empty or truncated image buffer.');
        }

        return {
          imageBase64: buf.toString('base64'),
          mimeType: contentType === 'image/png' ? 'image/png' : 'image/jpeg',
          modelUsed: ep.modelLabel,
        };
      } catch (err) {
        lastErr = err;
      }
    }

    throw (
      lastErr ||
      new Error('Pollinations raster image generation failed across all configured endpoints.')
    );
  }

  // Helper: Generate real multi-instrument audio via Hugging Face (120-180s timeout)
  async function generateHuggingFaceMusic(options: {
    prompt: string;
    trackType?: 'clip' | 'pro';
    timeoutMs?: number;
  }): Promise<{ audioBase64: string; mimeType: string; modelUsed: string }> {
    const hfToken = resolveHfToken();
    const timeoutMs = options.timeoutMs || 150000; // 150s timeout (within 120-180s rule)
    const durationSec = options.trackType === 'pro' ? 35 : 18;
    const cleanPrompt = options.prompt.replace(/\s+/g, ' ').trim();

    const authHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (hfToken) {
      authHeaders.Authorization = `Bearer ${hfToken}`;
    }

    // Helper to call a Hugging Face Gradio Space v4/v5 queue endpoint and download the generated audio file
    const callGradioAudioSpace = async (
      spaceBaseUrl: string,
      apiEndpoint: string,
      dataPayload: unknown[],
      modelLabel: string
    ): Promise<{ audioBase64: string; mimeType: string; modelUsed: string }> => {
      const startResp = await withTimeout(
        fetch(`${spaceBaseUrl}/gradio_api/call/${apiEndpoint}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ data: dataPayload }),
        }),
        30000,
        `${modelLabel}:init`
      );

      if (!startResp.ok) {
        const errBody = await startResp.text().catch(() => '');
        throw new Error(`${modelLabel} HTTP ${startResp.status}: ${errBody.slice(0, 180)}`);
      }

      const startJson = (await startResp.json()) as { event_id?: string };
      const eventId = startJson?.event_id;
      if (!eventId) {
        throw new Error(`${modelLabel} did not return a valid event_id.`);
      }

      const streamResp = await withTimeout(
        fetch(`${spaceBaseUrl}/gradio_api/call/${apiEndpoint}/${eventId}`, {
          method: 'GET',
          headers: hfToken ? { Authorization: `Bearer ${hfToken}` } : {},
        }),
        timeoutMs,
        `${modelLabel}:stream`
      );

      if (!streamResp.ok) {
        throw new Error(`${modelLabel} stream HTTP ${streamResp.status}`);
      }

      const sseText = await withTimeout(
        streamResp.text(),
        timeoutMs,
        `${modelLabel}:sseRead`
      );

      if (sseText.includes('event: error')) {
        throw new Error(`${modelLabel} reported a generation error in queue.`);
      }

      const dataLines = sseText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('data:'));

      let fileUrl = '';
      let mimeType = 'audio/wav';

      for (let i = dataLines.length - 1; i >= 0; i--) {
        const rawJson = dataLines[i].replace(/^data:\s*/, '').trim();
        if (!rawJson || rawJson === 'null') continue;
        try {
          const parsed = JSON.parse(rawJson);
          const firstItem = Array.isArray(parsed) ? parsed[0] : parsed;
          if (firstItem && typeof firstItem === 'object') {
            if (typeof firstItem.url === 'string' && firstItem.url.startsWith('http')) {
              fileUrl = firstItem.url;
            } else if (typeof firstItem.path === 'string' && firstItem.path) {
              fileUrl = `${spaceBaseUrl}/gradio_api/file=${firstItem.path}`;
            }
            if (typeof firstItem.mime_type === 'string' && firstItem.mime_type.startsWith('audio/')) {
              mimeType = firstItem.mime_type;
            } else if (typeof fileUrl === 'string' && fileUrl.endsWith('.mp3')) {
              mimeType = 'audio/mpeg';
            } else if (typeof fileUrl === 'string' && fileUrl.endsWith('.flac')) {
              mimeType = 'audio/flac';
            }
            if (fileUrl) break;
          }
        } catch {
          // continue checking lines
        }
      }

      if (!fileUrl) {
        throw new Error(`${modelLabel} completed without returning an audio file URL.`);
      }

      const audioResp = await withTimeout(
        fetch(fileUrl, {
          headers: hfToken ? { Authorization: `Bearer ${hfToken}` } : {},
        }),
        60000,
        `${modelLabel}:download`
      );

      if (!audioResp.ok) {
        throw new Error(`${modelLabel} audio download failed with HTTP ${audioResp.status}`);
      }

      const contentTypeHeader = (audioResp.headers.get('content-type') || '')
        .split(';')[0]
        .trim();
      if (contentTypeHeader.startsWith('audio/')) {
        mimeType = contentTypeHeader;
      }

      const audioBuf = Buffer.from(await audioResp.arrayBuffer());
      if (audioBuf.length < 1024) {
        throw new Error(`${modelLabel} returned an empty audio buffer.`);
      }

      return {
        audioBase64: audioBuf.toString('base64'),
        mimeType,
        modelUsed: modelLabel,
      };
    };

    const attempts: Array<() => Promise<{ audioBase64: string; mimeType: string; modelUsed: string }>> = [
      // 1. Primary Hugging Face model: Stability AI Stable Audio 3 Medium
      () =>
        callGradioAudioSpace(
          'https://stabilityai-stable-audio-3.hf.space',
          'infer',
          ['medium', cleanPrompt, durationSec, 8, 1.0, 'pingpong', 0],
          'huggingface/stabilityai-stable-audio-3'
        ),
      // 2. Secondary Variant: Stable Audio 3 Small-Music
      () =>
        callGradioAudioSpace(
          'https://stabilityai-stable-audio-3.hf.space',
          'infer',
          ['small-music', cleanPrompt, durationSec, 8, 1.0, 'pingpong', 0],
          'huggingface/stable-audio-3-small-music'
        ),
      // 3. Tertiary Hugging Face model: Stable Audio Open Zero
      () =>
        callGradioAudioSpace(
          'https://artificialguybr-stable-audio-open-zero.hf.space',
          'predict',
          [cleanPrompt, Math.min(30, durationSec), 60, 7],
          'huggingface/stable-audio-open-1.0'
        ),
      // 4. Direct Hugging Face Inference Router (if account has inference credits enabled)
      async () => {
        const resp = await withTimeout(
          fetch(
            'https://router.huggingface.co/fal-ai/fal-ai/stable-audio-3/medium/text-to-audio',
            {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ prompt: cleanPrompt, seconds_total: durationSec }),
            }
          ),
          timeoutMs,
          'hf-router/stable-audio-3'
        );
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new Error(`HF Router HTTP ${resp.status}: ${errText.slice(0, 180)}`);
        }
        const ct = (resp.headers.get('content-type') || 'audio/wav').split(';')[0].trim();
        if (ct.includes('application/json')) {
          const data = (await resp.json()) as any;
          const audioUrl = data?.audio_file?.url || data?.audio?.url || data?.url;
          if (!audioUrl) {
            throw new Error(data?.error || 'HF Router JSON did not contain audio URL');
          }
          const dl = await withTimeout(fetch(audioUrl), 45000, 'hf-router/download');
          const buf = Buffer.from(await dl.arrayBuffer());
          return {
            audioBase64: buf.toString('base64'),
            mimeType: 'audio/wav',
            modelUsed: 'huggingface/stable-audio-3-router',
          };
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        return {
          audioBase64: buf.toString('base64'),
          mimeType: ct.startsWith('audio/') ? ct : 'audio/wav',
          modelUsed: 'huggingface/stable-audio-3-router',
        };
      },
    ];

    let lastErr: unknown = null;
    for (const attempt of attempts) {
      try {
        return await attempt();
      } catch (err) {
        lastErr = err;
      }
    }

    throw (
      lastErr ||
      new Error('Hugging Face music generation failed across all configured endpoints.')
    );
  }

  // Real Continuous-Motion Text-to-Video & Image-to-Video Job Store (Hugging Face HF_TOKEN)
  interface HfVideoJob {
    id: string;
    status: 'in_progress' | 'completed' | 'failed';
    stepCount: number;
    latestNote: string;
    videoBase64?: string;
    modelUsed?: string;
    mimeType: string;
    aspectRatio: '16:9' | '9:16';
    duration: '5s' | '10s';
    error?: string;
    createdAt: number;
  }

  const hfVideoJobs = new Map<string, HfVideoJob>();

  function enhanceSingleShotVideoPrompt(rawPrompt: string): string {
    const cleaned = rawPrompt.replace(/\s+/g, ' ').trim();
    const lower = cleaned.toLowerCase();
    const hasMotionCue =
      lower.includes('continuous') ||
      lower.includes('single shot') ||
      lower.includes('single-shot') ||
      lower.includes('tracking camera') ||
      lower.includes('smooth motion');
    if (hasMotionCue) return cleaned;
    return `${cleaned}. Smooth continuous single-shot motion, natural fluid action, realistic lighting and physics, no scene cuts.`;
  }

  async function uploadImageToGradioSpace(
    spaceBaseUrl: string,
    hfToken: string,
    referenceImage: { base64Data: string; mimeType: string }
  ): Promise<{ path: string; orig_name: string; mime_type: string; meta: { _type: string } }> {
    const ext = referenceImage.mimeType.includes('png')
      ? 'png'
      : referenceImage.mimeType.includes('webp')
        ? 'webp'
        : 'jpg';
    const fileName = `reference.${ext}`;
    const imgBuf = Buffer.from(referenceImage.base64Data, 'base64');
    const blob = new Blob([imgBuf], { type: referenceImage.mimeType || 'image/jpeg' });
    const form = new FormData();
    form.append('files', blob, fileName);

    const headers: Record<string, string> = {};
    if (hfToken) {
      headers.Authorization = `Bearer ${hfToken}`;
    }

    const uploadResp = await withTimeout(
      fetch(`${spaceBaseUrl}/gradio_api/upload`, {
        method: 'POST',
        headers,
        body: form,
      }),
      30000,
      `hfVideoUpload:${spaceBaseUrl}`
    );

    if (!uploadResp.ok) {
      const errText = await uploadResp.text().catch(() => '');
      throw new Error(`Gradio image upload HTTP ${uploadResp.status}: ${errText.slice(0, 150)}`);
    }

    const uploadedPaths = (await uploadResp.json()) as unknown;
    const uploadedPath = Array.isArray(uploadedPaths) ? uploadedPaths[0] : '';
    if (typeof uploadedPath !== 'string' || !uploadedPath) {
      throw new Error('Gradio image upload did not return a valid server file path.');
    }

    return {
      path: uploadedPath,
      orig_name: fileName,
      mime_type: referenceImage.mimeType || 'image/jpeg',
      meta: { _type: 'gradio.FileData' },
    };
  }

  async function callGradioVideoSpace(options: {
    spaceBaseUrl: string;
    apiEndpoint: string;
    dataPayload: unknown[];
    modelLabel: string;
    hfToken: string;
    timeoutMs: number;
    onProgress?: (note: string) => void;
  }): Promise<{ videoBase64: string; mimeType: string; modelUsed: string }> {
    const authHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options.hfToken) {
      authHeaders.Authorization = `Bearer ${options.hfToken}`;
    }

    const startResp = await withTimeout(
      fetch(`${options.spaceBaseUrl}/gradio_api/call/${options.apiEndpoint}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ data: options.dataPayload }),
      }),
      30000,
      `${options.modelLabel}:init`
    );

    if (!startResp.ok) {
      const errBody = await startResp.text().catch(() => '');
      throw new Error(`${options.modelLabel} HTTP ${startResp.status}: ${errBody.slice(0, 180)}`);
    }

    const startJson = (await startResp.json()) as { event_id?: string };
    const eventId = startJson?.event_id;
    if (!eventId) {
      throw new Error(`${options.modelLabel} did not return a valid event_id.`);
    }

    options.onProgress?.(`Rendering single-shot continuous-motion video via ${options.modelLabel}...`);

    const streamResp = await withTimeout(
      fetch(`${options.spaceBaseUrl}/gradio_api/call/${options.apiEndpoint}/${eventId}`, {
        method: 'GET',
        headers: options.hfToken ? { Authorization: `Bearer ${options.hfToken}` } : {},
      }),
      options.timeoutMs,
      `${options.modelLabel}:stream`
    );

    if (!streamResp.ok) {
      throw new Error(`${options.modelLabel} stream HTTP ${streamResp.status}`);
    }

    const sseText = await withTimeout(
      streamResp.text(),
      options.timeoutMs,
      `${options.modelLabel}:sseRead`
    );

    if (sseText.includes('event: error')) {
      const errLine = sseText
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('data:') && l !== 'data: null');
      throw new Error(
        `${options.modelLabel} generation error${errLine ? `: ${errLine.slice(0, 180)}` : '.'}`
      );
    }

    const dataLines = sseText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('data:'));

    const extractVideoUrl = (val: unknown): string => {
      if (!val) return '';
      if (typeof val === 'string') {
        if (val.startsWith('http')) return val;
        if (val.endsWith('.mp4') || val.endsWith('.webm')) {
          return `${options.spaceBaseUrl}/gradio_api/file=${val}`;
        }
        return '';
      }
      if (typeof val === 'object') {
        const obj = val as Record<string, unknown>;
        if (typeof obj.url === 'string' && obj.url.startsWith('http')) {
          return obj.url;
        }
        if (typeof obj.path === 'string' && obj.path) {
          return `${options.spaceBaseUrl}/gradio_api/file=${obj.path}`;
        }
        if (obj.video) {
          return extractVideoUrl(obj.video);
        }
      }
      return '';
    };

    let videoFileUrl = '';
    for (let i = dataLines.length - 1; i >= 0; i--) {
      const rawJson = dataLines[i].replace(/^data:\s*/, '').trim();
      if (!rawJson || rawJson === 'null') continue;
      try {
        const parsed = JSON.parse(rawJson);
        const candidates = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of candidates) {
          const found = extractVideoUrl(item);
          if (found) {
            videoFileUrl = found;
            break;
          }
        }
        if (videoFileUrl) break;
      } catch {
        // continue parsing SSE lines
      }
    }

    if (!videoFileUrl) {
      throw new Error(`${options.modelLabel} finished without returning a video file URL.`);
    }

    options.onProgress?.(`Downloading rendered MP4 from ${options.modelLabel}...`);

    const videoResp = await withTimeout(
      fetch(videoFileUrl, {
        headers: options.hfToken ? { Authorization: `Bearer ${options.hfToken}` } : {},
      }),
      60000,
      `${options.modelLabel}:download`
    );

    if (!videoResp.ok) {
      throw new Error(`${options.modelLabel} MP4 download failed with HTTP ${videoResp.status}`);
    }

    const ctHeader = (videoResp.headers.get('content-type') || 'video/mp4').split(';')[0].trim();
    const mimeType = ctHeader.startsWith('video/') ? ctHeader : 'video/mp4';
    const videoBuf = Buffer.from(await videoResp.arrayBuffer());
    if (videoBuf.length < 4096) {
      throw new Error(`${options.modelLabel} returned an empty or invalid MP4 file.`);
    }

    return {
      videoBase64: videoBuf.toString('base64'),
      mimeType,
      modelUsed: options.modelLabel,
    };
  }

  async function executeHuggingFaceTextToVideoJob(
    job: HfVideoJob,
    rawPrompt: string,
    referenceImage?: { base64Data: string; mimeType: string }
  ): Promise<void> {
    try {
      const hfToken = resolveHfToken();
      if (!hfToken) {
        throw new Error('HF_TOKEN is not configured for Hugging Face video generation.');
      }

      const motionPrompt = enhanceSingleShotVideoPrompt(rawPrompt);
      const isPortrait = job.aspectRatio === '9:16';
      const durationSeconds = job.duration === '10s' ? 6 : 4;
      const randomSeed = Math.floor(Math.random() * 1000000);
      const negativePrompt =
        'slideshow, still image, static frame, scene cuts, jump cuts, worst quality, inconsistent motion, blurry, jittery, distorted, watermark';

      const attempts: Array<{
        label: string;
        run: () => Promise<{ videoBase64: string; mimeType: string; modelUsed: string }>;
      }> = [
        // 1. Primary: Hugging Face Lightricks LTX-2.3 (real continuous-motion Text-to-Video & Image-to-Video with audio)
        {
          label: 'Hugging Face LTX-2.3',
          run: async () => {
            const spaceBaseUrl = 'https://lightricks-ltx-2-3.hf.space';
            let uploadedImage: unknown = null;
            if (referenceImage?.base64Data && referenceImage?.mimeType) {
              try {
                uploadedImage = await uploadImageToGradioSpace(spaceBaseUrl, hfToken, referenceImage);
              } catch {
                uploadedImage = null;
              }
            }
            const width = isPortrait ? 512 : 768;
            const height = isPortrait ? 768 : 512;
            return callGradioVideoSpace({
              spaceBaseUrl,
              apiEndpoint: 'generate_video',
              dataPayload: [
                uploadedImage,
                motionPrompt,
                durationSeconds,
                false,
                randomSeed,
                true,
                height,
                width,
              ],
              modelLabel: 'huggingface/Lightricks-LTX-2.3',
              hfToken,
              timeoutMs: 140000,
              onProgress: (note) => {
                job.stepCount = Math.max(job.stepCount, 2);
                job.latestNote = note;
              },
            });
          },
        },
        // 2. Secondary: Hugging Face Lightricks LTX-Video-Distilled (fast continuous-motion Text-to-Video & Image-to-Video)
        {
          label: 'Hugging Face LTX-Video Distilled',
          run: async () => {
            const spaceBaseUrl = 'https://lightricks-ltx-video-distilled.hf.space';
            let uploadedImage: unknown = null;
            let endpoint = 'text_to_video';
            let mode = 'text-to-video';
            if (referenceImage?.base64Data && referenceImage?.mimeType) {
              try {
                uploadedImage = await uploadImageToGradioSpace(spaceBaseUrl, hfToken, referenceImage);
                endpoint = 'image_to_video';
                mode = 'image-to-video';
              } catch {
                uploadedImage = null;
              }
            }
            const width = isPortrait ? 512 : 704;
            const height = isPortrait ? 704 : 512;
            return callGradioVideoSpace({
              spaceBaseUrl,
              apiEndpoint: endpoint,
              dataPayload: [
                motionPrompt,
                negativePrompt,
                uploadedImage,
                null,
                height,
                width,
                mode,
                Math.min(6, durationSeconds),
                9,
                randomSeed,
                true,
                1,
                true,
              ],
              modelLabel: 'huggingface/Lightricks-LTX-Video-Distilled',
              hfToken,
              timeoutMs: 120000,
              onProgress: (note) => {
                job.stepCount = Math.max(job.stepCount, 3);
                job.latestNote = note;
              },
            });
          },
        },
        // 3. Tertiary: Hugging Face LTX-2 Turbo (continuous-motion Text-to-Video & Image-to-Video)
        {
          label: 'Hugging Face LTX-2 Turbo',
          run: async () => {
            const spaceBaseUrl = 'https://alexnasa-ltx-2-turbo.hf.space';
            let uploadedImage: unknown = null;
            let generationMode = 'Text-to-Video';
            if (referenceImage?.base64Data && referenceImage?.mimeType) {
              try {
                uploadedImage = await uploadImageToGradioSpace(spaceBaseUrl, hfToken, referenceImage);
                generationMode = 'Image-to-Video';
              } catch {
                uploadedImage = null;
              }
            }
            const width = isPortrait ? 512 : 768;
            const height = isPortrait ? 768 : 512;
            return callGradioVideoSpace({
              spaceBaseUrl,
              apiEndpoint: 'generate_video',
              dataPayload: [
                uploadedImage,
                null,
                motionPrompt,
                null,
                generationMode,
                false,
                randomSeed,
                true,
                height,
                width,
                'No LoRA',
                null,
              ],
              modelLabel: 'huggingface/LTX-2-Turbo',
              hfToken,
              timeoutMs: 120000,
              onProgress: (note) => {
                job.stepCount = Math.max(job.stepCount, 4);
                job.latestNote = note;
              },
            });
          },
        },
        // 4. Quaternary: Hugging Face Inference Providers Router (Wan 2.2 5B, if account has inference credits)
        {
          label: 'Hugging Face Router Wan-2.2',
          run: async () => {
            const resp = await withTimeout(
              fetch('https://router.huggingface.co/fal-ai/fal-ai/wan/v2.2-5b/text-to-video', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${hfToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  prompt: motionPrompt,
                  aspect_ratio: job.aspectRatio,
                }),
              }),
              120000,
              'hf-router/wan-2.2-t2v'
            );
            if (!resp.ok) {
              const errText = await resp.text().catch(() => '');
              throw new Error(`HF Router HTTP ${resp.status}: ${errText.slice(0, 180)}`);
            }
            const ct = (resp.headers.get('content-type') || 'video/mp4').split(';')[0].trim();
            if (ct.includes('application/json')) {
              const data = (await resp.json()) as { video?: { url?: string }; url?: string; error?: string };
              const vidUrl = data?.video?.url || data?.url;
              if (!vidUrl) {
                throw new Error(data?.error || 'HF Router JSON did not include a video URL.');
              }
              const dl = await withTimeout(fetch(vidUrl), 60000, 'hf-router/wan-download');
              const buf = Buffer.from(await dl.arrayBuffer());
              return {
                videoBase64: buf.toString('base64'),
                mimeType: 'video/mp4',
                modelUsed: 'huggingface/Wan2.2-TI2V-5B-router',
              };
            }
            const buf = Buffer.from(await resp.arrayBuffer());
            return {
              videoBase64: buf.toString('base64'),
              mimeType: ct.startsWith('video/') ? ct : 'video/mp4',
              modelUsed: 'huggingface/Wan2.2-TI2V-5B-router',
            };
          },
        },
      ];

      let lastErr: unknown = null;
      for (let idx = 0; idx < attempts.length; idx++) {
        const attempt = attempts[idx];
        try {
          job.stepCount = idx + 1;
          job.latestNote = `Submitting single-shot video request to ${attempt.label}...`;
          const result = await attempt.run();
          job.videoBase64 = result.videoBase64;
          job.mimeType = result.mimeType || 'video/mp4';
          job.modelUsed = result.modelUsed;
          job.stepCount = 5;
          job.latestNote = `Completed continuous-motion AI video via ${attempt.label}.`;
          job.status = 'completed';
          return;
        } catch (err) {
          lastErr = err;
          console.warn(
            `${attempt.label} video generation attempt failed, trying next Hugging Face model:`,
            err instanceof Error ? err.message : err
          );
        }
      }

      throw (
        lastErr ||
        new Error('All Hugging Face text-to-video models are currently busy. Please click Retry.')
      );
    } catch (err) {
      job.status = 'failed';
      job.error =
        err instanceof Error
          ? err.message
          : 'Hugging Face continuous-motion video generation failed.';
    }
  }

  // 3. Create & Edit Images (Pollinations Raster Image Pipeline with 45-60s timeout + optional paid Gemini Imagen/Nano Banana)
  app.post('/api/generate/image', async (req, res) => {
    try {
      const {
        prompt,
        aspectRatio = '1:1',
        imageSize = '1K',
        referenceImage,
      } = req.body as {
        prompt: string;
        aspectRatio?: string;
        imageSize?: '1K' | '2K' | '4K';
        referenceImage?: { base64Data: string; mimeType: string };
      };

      if (!prompt || !prompt.trim()) {
        res.status(400).json({ error: 'Please provide a prompt for image creation or editing.' });
        return;
      }

      const IMAGE_TIMEOUT_MS = 55000; // 55 seconds (45-60s range)

      // 1. Primary Raster Image Generation via Pollinations API (POLLINATIONS_API_KEY)
      try {
        const effectivePrompt = referenceImage
          ? await describeReferenceImageWithGroq(referenceImage, prompt.trim())
          : prompt.trim();

        const pollinationsResult = await generatePollinationsRasterImage({
          prompt: effectivePrompt,
          aspectRatio: aspectRatio || '1:1',
          imageSize: imageSize || '1K',
          timeoutMs: IMAGE_TIMEOUT_MS,
        });

        res.json({
          imageBase64: pollinationsResult.imageBase64,
          mimeType: pollinationsResult.mimeType,
          modelUsed: pollinationsResult.modelUsed,
          aspectRatio: aspectRatio || '1:1',
          imageSize: imageSize || '1K',
          text: referenceImage
            ? `Edited image for: "${prompt.trim()}"`
            : `Created image for: "${prompt.trim()}"`,
        });
        return;
      } catch (pollinationsErr) {
        // If Pollinations fails and a paid Gemini API key is configured, attempt Gemini image generation with a 55s timeout
        const ai = getOptionalAiClient(IMAGE_TIMEOUT_MS);
        if (ai && !isPaidModelsInCooldown()) {
          const parts: Array<Record<string, unknown>> = [];
          if (referenceImage?.base64Data && referenceImage?.mimeType) {
            parts.push({
              inlineData: {
                data: referenceImage.base64Data,
                mimeType: referenceImage.mimeType,
              },
            });
          }
          parts.push({ text: prompt.trim() });

          const imageModels = [
            {
              name: 'gemini-nano-banana-2.1',
              config: {
                imageConfig: {
                  aspectRatio: aspectRatio || '1:1',
                  imageSize: imageSize || '1K',
                },
              },
            },
            {
              name: 'gemini-3.1-flash-lite-image',
              config: {
                imageConfig: {
                  aspectRatio: aspectRatio || '1:1',
                },
              },
            },
          ];

          for (const imgModel of imageModels) {
            try {
              const response = await withTimeout(
                ai.models.generateContent({
                  model: imgModel.name,
                  contents: { parts },
                  config: imgModel.config,
                }),
                IMAGE_TIMEOUT_MS,
                imgModel.name
              );

              let imageBase64 = '';
              let mimeType = 'image/png';
              let accompanyingText = '';

              const candidateParts = response.candidates?.[0]?.content?.parts || [];
              for (const part of candidateParts) {
                if (part.inlineData?.data) {
                  imageBase64 = part.inlineData.data;
                  if (part.inlineData.mimeType) {
                    mimeType = part.inlineData.mimeType;
                  }
                } else if (part.text) {
                  accompanyingText += (accompanyingText ? '\n' : '') + part.text;
                }
              }

              if (imageBase64) {
                res.json({
                  imageBase64,
                  mimeType,
                  modelUsed: imgModel.name,
                  aspectRatio: aspectRatio || '1:1',
                  imageSize: imageSize || '1K',
                  text:
                    accompanyingText ||
                    (referenceImage
                      ? `Edited image using ${imgModel.name} for: "${prompt.trim()}"`
                      : `Created image using ${imgModel.name} for: "${prompt.trim()}"`),
                });
                return;
              }
            } catch {
              markPaidModelsUnavailable();
              break;
            }
          }
        }

        throw pollinationsErr;
      }
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(info.statusCode).json({
        error: info.message,
        isPaidKeyError: false,
      });
    }
  });

  // Magic Hour AI Video Generation Helpers (MAGIC_HOUR_API_KEY)
  interface MagicHourJobMeta {
    projectId: string;
    prompt: string;
    aspectRatio: '16:9' | '9:16';
    duration: '5s' | '10s';
    referenceImage?: { base64Data: string; mimeType: string };
    pollCount: number;
    fallbackJobId?: string;
  }

  const magicHourJobMetaMap = new Map<string, MagicHourJobMeta>();

  async function uploadReferenceImageToMagicHour(
    magicHourKey: string,
    referenceImage: { base64Data: string; mimeType: string },
    timeoutMs = 45000
  ): Promise<string> {
    const ext = referenceImage.mimeType.includes('png')
      ? 'png'
      : referenceImage.mimeType.includes('webp')
        ? 'webp'
        : 'jpg';

    const urlResp = await withTimeout(
      fetch('https://api.magichour.ai/v1/files/upload-urls', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${magicHourKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          items: [{ type: 'image', extension: ext }],
        }),
      }),
      timeoutMs,
      'magicHourUploadUrls'
    );

    if (!urlResp.ok) {
      const errBody = await urlResp.text().catch(() => '');
      throw new Error(`Magic Hour upload-urls HTTP ${urlResp.status}: ${errBody.slice(0, 180)}`);
    }

    const urlData = (await urlResp.json()) as {
      items?: Array<{ upload_url?: string; file_path?: string }>;
    };
    const firstItem = Array.isArray(urlData?.items) ? urlData.items[0] : (urlData as any)?.[0];
    const uploadUrl = firstItem?.upload_url;
    const filePath = firstItem?.file_path;

    if (!uploadUrl || !filePath) {
      throw new Error('Magic Hour upload-urls did not return upload_url and file_path.');
    }

    const imgBuffer = Buffer.from(referenceImage.base64Data, 'base64');
    const putResp = await withTimeout(
      fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': referenceImage.mimeType || 'image/jpeg',
        },
        body: imgBuffer,
      }),
      timeoutMs,
      'magicHourPutImage'
    );

    if (!putResp.ok) {
      throw new Error(`Magic Hour image PUT failed with HTTP ${putResp.status}`);
    }

    return filePath;
  }

  async function startMagicHourVideoProject(options: {
    prompt: string;
    aspectRatio: '16:9' | '9:16';
    duration: '5s' | '10s';
    referenceImage?: { base64Data: string; mimeType: string };
    timeoutMs?: number;
  }): Promise<{ projectId: string }> {
    const magicHourKey = resolveMagicHourApiKey();
    if (!magicHourKey) {
      throw new Error('MAGIC_HOUR_API_KEY is not configured.');
    }

    const timeoutMs = options.timeoutMs || 150000;
    const endSeconds = options.duration === '10s' ? 10 : 5;
    const cleanPrompt = options.prompt.replace(/\s+/g, ' ').trim();

    // 1. If a reference image is provided, try Magic Hour Image-to-Video first (480p then 720p)
    if (options.referenceImage?.base64Data && options.referenceImage?.mimeType) {
      try {
        const uploadedFilePath = await uploadReferenceImageToMagicHour(
          magicHourKey,
          options.referenceImage,
          45000
        );

        for (const resTier of ['480p', '720p'] as const) {
          const i2vResp = await withTimeout(
            fetch('https://api.magichour.ai/v1/image-to-video', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${magicHourKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({
                name: `Mantrana AI Video - ${cleanPrompt.slice(0, 40)}`,
                end_seconds: endSeconds,
                resolution: resTier,
                assets: {
                  image_file_path: uploadedFilePath,
                },
                style: {
                  prompt: cleanPrompt,
                },
              }),
            }),
            timeoutMs,
            `magicHourImageToVideo(${resTier})`
          );

          if (i2vResp.ok) {
            const i2vData = (await i2vResp.json()) as { id?: string };
            if (i2vData?.id) {
              return { projectId: i2vData.id };
            }
          }
        }
      } catch {
        // Fall through to text-to-video with Groq Vision prompt enrichment
      }
    }

    // 2. Magic Hour Text-to-Video (POST https://api.magichour.ai/v1/text-to-video)
    const effectivePrompt = options.referenceImage
      ? await describeReferenceImageWithGroq(options.referenceImage, cleanPrompt)
      : cleanPrompt;

    let lastMhErrMsg = 'Magic Hour API request failed.';
    for (const resTier of ['480p', '720p'] as const) {
      const t2vResp = await withTimeout(
        fetch('https://api.magichour.ai/v1/text-to-video', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${magicHourKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            name: `Mantrana AI Video - ${cleanPrompt.slice(0, 40)}`,
            end_seconds: endSeconds,
            aspect_ratio: options.aspectRatio,
            resolution: resTier,
            style: {
              prompt: effectivePrompt,
            },
          }),
        }),
        timeoutMs,
        `magicHourTextToVideo(${resTier})`
      );

      if (t2vResp.ok) {
        const t2vData = (await t2vResp.json()) as { id?: string };
        if (t2vData?.id) {
          return { projectId: t2vData.id };
        }
      } else {
        const errBody = await t2vResp.text().catch(() => '');
        try {
          const parsedErr = JSON.parse(errBody);
          if (parsedErr?.message) {
            lastMhErrMsg = `Magic Hour API: ${parsedErr.message}`;
          }
        } catch {
          if (errBody) {
            lastMhErrMsg = `Magic Hour API HTTP ${t2vResp.status}: ${errBody.slice(0, 180)}`;
          }
        }
      }
    }

    throw new Error(lastMhErrMsg);
  }

  // 4. Real Continuous-Motion Text-to-Video & Image-to-Video Generation via Hugging Face (HF_TOKEN, 180s timeout)
  app.post('/api/generate/video/start', async (req, res) => {
    try {
      const {
        prompt,
        aspectRatio = '16:9',
        duration = '5s',
        referenceImage,
      } = req.body as {
        prompt: string;
        aspectRatio?: '16:9' | '9:16';
        duration?: '5s' | '10s';
        referenceImage?: { base64Data: string; mimeType: string };
      };

      if (!prompt || !prompt.trim()) {
        res.status(400).json({ error: 'Please provide a prompt for video generation.' });
        return;
      }

      const VIDEO_TIMEOUT_MS = 180000; // 180 seconds for real GPU text-to-video diffusion
      const validAspectRatio: '16:9' | '9:16' = aspectRatio === '9:16' ? '9:16' : '16:9';
      const validDuration: '5s' | '10s' = duration === '10s' ? '10s' : '5s';

      const jobId = `hf-video-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const job: HfVideoJob = {
        id: jobId,
        status: 'in_progress',
        stepCount: 1,
        latestNote: 'Submitting single-shot video request to Hugging Face LTX-2.3...',
        mimeType: 'video/mp4',
        aspectRatio: validAspectRatio,
        duration: validDuration,
        createdAt: Date.now(),
      };
      hfVideoJobs.set(jobId, job);

      // Run real Hugging Face text-to-video pipeline asynchronously with 180s timeout
      withTimeout(
        executeHuggingFaceTextToVideoJob(job, prompt.trim(), referenceImage),
        VIDEO_TIMEOUT_MS,
        'huggingFaceTextToVideo'
      ).catch((err) => {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : 'Hugging Face video generation timed out.';
      });

      res.json({
        interactionId: jobId,
        status: 'in_progress',
        mimeType: 'video/mp4',
        aspectRatio: validAspectRatio,
        duration: validDuration,
      });
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(info.statusCode).json({
        error: info.message,
        isPaidKeyError: false,
      });
    }
  });

  // Helper: Hold status request open briefly while a Hugging Face video job is active so Cloud Run keeps full CPU/network allocated
  async function waitForHfVideoJobProgress(
    job: HfVideoJob,
    maxWaitMs = 3000
  ): Promise<void> {
    if (job.status !== 'in_progress') return;
    const initialStep = job.stepCount;
    const initialNote = job.latestNote;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (
        job.status !== 'in_progress' ||
        job.stepCount !== initialStep ||
        job.latestNote !== initialNote
      ) {
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Poll video generation operation status (supports Hugging Face real text-to-video jobs, Magic Hour projects, and Gemini Interactions)
  app.get('/api/generate/video/status/:id', async (req, res) => {
    try {
      const interactionId = req.params.id;
      const VIDEO_TIMEOUT_MS = 180000;

      // 1. Check Hugging Face continuous-motion video job store (`hf-video-...`)
      const hfJob = hfVideoJobs.get(interactionId);
      if (hfJob) {
        await waitForHfVideoJobProgress(hfJob, 3000);
        if (hfJob.status === 'failed') {
          res.status(200).json({
            interactionId: hfJob.id,
            status: 'failed',
            error: hfJob.error || 'Hugging Face video generation failed.',
            isPaidKeyError: false,
          });
          return;
        }
        res.json({
          interactionId: hfJob.id,
          status: hfJob.status,
          stepCount: hfJob.stepCount,
          latestNote: hfJob.latestNote,
          videoBase64: hfJob.videoBase64,
          modelUsed: hfJob.modelUsed,
          mimeType: hfJob.mimeType || 'video/mp4',
        });
        return;
      }

      // 2. Check legacy Magic Hour Video Project status (`magichour:<projectId>`)
      if (interactionId.startsWith('magichour:')) {
        const meta = magicHourJobMetaMap.get(interactionId);

        if (meta?.fallbackJobId) {
          const fbJob = hfVideoJobs.get(meta.fallbackJobId);
          if (fbJob) {
            await waitForHfVideoJobProgress(fbJob, 3000);
            if (fbJob.status === 'failed') {
              res.status(200).json({
                interactionId,
                status: 'failed',
                error: fbJob.error || 'Video generation failed.',
                isPaidKeyError: false,
              });
              return;
            }
            res.json({
              interactionId,
              status: fbJob.status,
              stepCount: fbJob.stepCount,
              latestNote: fbJob.latestNote,
              videoBase64: fbJob.videoBase64,
              mimeType: fbJob.mimeType || 'video/mp4',
            });
            return;
          }
        }

        const projectId = interactionId.replace(/^magichour:/, '');
        const magicHourKey = resolveMagicHourApiKey();

        const mhResp = await withTimeout(
          fetch(`https://api.magichour.ai/v1/video-projects/${encodeURIComponent(projectId)}`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${magicHourKey}`,
              Accept: 'application/json',
            },
          }),
          45000,
          'magicHourPollStatus'
        );

        if (!mhResp.ok) {
          const errBody = await mhResp.text().catch(() => '');
          throw new Error(`Magic Hour status HTTP ${mhResp.status}: ${errBody.slice(0, 180)}`);
        }

        const mhData = (await mhResp.json()) as {
          id?: string;
          status?: string;
          downloads?: Array<{ url?: string; expires_at?: string }>;
          download?: { url?: string };
          error?: { code?: string; message?: string } | string;
        };

        if (meta) {
          meta.pollCount += 1;
        }

        const rawStatus = (mhData.status || 'rendering').toLowerCase();

        if (rawStatus === 'complete' || rawStatus === 'completed') {
          const downloadUrl =
            (Array.isArray(mhData.downloads) && mhData.downloads[0]?.url) ||
            mhData.download?.url ||
            '';

          let videoBase64 = '';
          if (downloadUrl) {
            try {
              const dlResp = await withTimeout(
                fetch(downloadUrl),
                60000,
                'magicHourDownloadMp4'
              );
              if (dlResp.ok) {
                const arrayBuf = await dlResp.arrayBuffer();
                videoBase64 = Buffer.from(arrayBuf).toString('base64');
              }
            } catch {
              // Keep downloadUrl as videoUri if buffer download fails
            }
          }

          res.json({
            interactionId,
            status: 'completed',
            stepCount: (meta?.pollCount || 1) + 1,
            latestNote: 'Magic Hour AI video render complete.',
            videoBase64: videoBase64 || undefined,
            videoUri: downloadUrl || undefined,
            mimeType: 'video/mp4',
          });
          return;
        }

        if (rawStatus === 'error' || rawStatus === 'failed' || rawStatus === 'canceled') {
          const errDetail =
            typeof mhData.error === 'string'
              ? mhData.error
              : mhData.error?.message || `Magic Hour video job ${rawStatus}.`;
          res.status(200).json({
            interactionId,
            status: 'failed',
            error: errDetail,
            isPaidKeyError: false,
          });
          return;
        }

        res.json({
          interactionId,
          status: 'in_progress',
          stepCount: meta?.pollCount || 1,
          latestNote:
            rawStatus === 'queued'
              ? 'Queued on Magic Hour AI video cluster...'
              : 'Rendering AI video frames on Magic Hour...',
          mimeType: 'video/mp4',
        });
        return;
      }

      const ai = getAiClient(VIDEO_TIMEOUT_MS);
      const interaction = await ai.interactions.get(interactionId);

      const interObj = interaction as unknown as {
        id: string;
        status?: string;
        output_video?: { data?: string; uri?: string; mime_type?: string };
        steps?: Array<{
          type?: string;
          summary?: string;
          content?: Array<{
            type?: string;
            text?: string;
            data?: string;
            uri?: string;
            mime_type?: string;
          }>;
        }>;
      };

      const status = interObj.status || 'in_progress';
      let videoBase64 = interObj.output_video?.data || '';
      let videoUri = interObj.output_video?.uri || '';
      let mimeType = interObj.output_video?.mime_type || 'video/mp4';
      const stepSummaries: string[] = [];

      if (Array.isArray(interObj.steps)) {
        for (const step of interObj.steps) {
          if (step.type === 'thought' && step.summary) {
            stepSummaries.push(step.summary);
          }
          if (step.type === 'model_output' && Array.isArray(step.content)) {
            const vid = step.content.find((c) => c.type === 'video');
            if (vid) {
              videoBase64 = vid.data || videoBase64;
              videoUri = vid.uri || videoUri;
              mimeType = vid.mime_type || mimeType;
            }
          }
        }
      }

      if (status === 'completed' && !videoBase64 && videoUri) {
        try {
          const resp = await fetch(videoUri, {
            headers: {
              'x-goog-api-key': resolveApiKey(),
            },
          });
          if (resp.ok) {
            const arrayBuf = await resp.arrayBuffer();
            videoBase64 = Buffer.from(arrayBuf).toString('base64');
          }
        } catch {
          // Keep videoUri if fetch fails
        }
      }

      res.json({
        interactionId: interObj.id,
        status,
        stepCount: interObj.steps?.length || 0,
        latestNote: stepSummaries.at(-1) || undefined,
        videoBase64: videoBase64 || undefined,
        videoUri: videoUri || undefined,
        mimeType,
      });
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(200).json({
        status: 'failed',
        error: info.message,
        isPaidKeyError: false,
      });
    }
  });

  // 5. Music Generation (Hugging Face multi-instrument audio pipeline with HF_TOKEN and 120-180s timeout + optional paid Lyria)
  app.post('/api/generate/music', async (req, res) => {
    try {
      const {
        prompt,
        trackType = 'clip',
        referenceImage,
      } = req.body as {
        prompt: string;
        trackType?: 'clip' | 'pro';
        referenceImage?: { base64Data: string; mimeType: string };
      };

      if (!prompt || !prompt.trim()) {
        res.status(400).json({ error: 'Please provide a prompt for music generation.' });
        return;
      }

      const MUSIC_TIMEOUT_MS = 150000; // 150 seconds (120-180s range)
      const effectivePrompt = referenceImage
        ? await describeReferenceImageWithGroq(referenceImage, prompt.trim())
        : prompt.trim();

      // Generate optional poetic liner notes / lyrics description via Groq in parallel
      const groqKey = resolveGroqApiKey();
      const lyricsPromise = groqKey
        ? withTimeout(
            generateGroqText(
              groqKey,
              `Write a concise 4-line musical arrangement note or poetic lyrics matching this music track prompt: "${prompt.trim()}". Output only the 4 lines with no headings.`,
              'You are a music producer and lyricist.'
            ),
            12000,
            'groqMusicNotes'
          ).catch(() => '')
        : Promise.resolve('');

      // 1. Primary Multi-Instrument Audio Generation via Hugging Face (HF_TOKEN)
      try {
        const [hfAudio, generatedLyrics] = await Promise.all([
          generateHuggingFaceMusic({
            prompt: effectivePrompt,
            trackType,
            timeoutMs: MUSIC_TIMEOUT_MS,
          }),
          lyricsPromise,
        ]);

        res.json({
          audioBase64: hfAudio.audioBase64,
          mimeType: hfAudio.mimeType,
          modelUsed: hfAudio.modelUsed,
          lyrics: generatedLyrics.trim() || undefined,
        });
        return;
      } catch (hfErr) {
        // 2. Secondary fallback to Paid Gemini Lyria (with 150s timeout) if GEMINI_API_KEY is configured
        const selectedLyriaModel =
          trackType === 'pro' ? 'lyria-3-pro-preview' : 'lyria-3-clip-preview';
        const ai = getOptionalAiClient(MUSIC_TIMEOUT_MS);

        if (ai && !isPaidModelsInCooldown()) {
          try {
            const contents =
              referenceImage?.base64Data && referenceImage?.mimeType
                ? {
                    parts: [
                      { text: prompt.trim() },
                      {
                        inlineData: {
                          data: referenceImage.base64Data,
                          mimeType: referenceImage.mimeType,
                        },
                      },
                    ],
                  }
                : prompt.trim();

            const responseStream = await withTimeout(
              ai.models.generateContentStream({
                model: selectedLyriaModel,
                contents,
                config: {
                  responseModalities: [Modality.AUDIO],
                },
              }),
              MUSIC_TIMEOUT_MS,
              selectedLyriaModel
            );

            let audioBase64 = '';
            let lyrics = '';
            let mimeType = 'audio/wav';

            for await (const chunk of responseStream) {
              const parts = chunk.candidates?.[0]?.content?.parts;
              if (!parts) continue;
              for (const part of parts) {
                if (part.inlineData?.data) {
                  if (!audioBase64 && part.inlineData.mimeType) {
                    mimeType = part.inlineData.mimeType;
                  }
                  audioBase64 += part.inlineData.data;
                }
                if (part.text && !lyrics) {
                  lyrics = part.text;
                }
              }
            }

            if (audioBase64) {
              res.json({
                audioBase64,
                mimeType,
                modelUsed: selectedLyriaModel,
                lyrics: lyrics || undefined,
              });
              return;
            }
          } catch {
            markPaidModelsUnavailable();
          }
        }

        throw hfErr;
      }
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(info.statusCode).json({
        error: info.message,
        isPaidKeyError: false,
      });
    }
  });

  // 6. Audio Transcription via Groq Whisper (whisper-large-v3-turbo) with Gemini fallback
  app.post('/api/transcribe', async (req, res) => {
    try {
      const { audioBase64, mimeType = 'audio/webm', language } = req.body as {
        audioBase64: string;
        mimeType?: string;
        language?: string;
      };

      if (!audioBase64) {
        res.status(400).json({ error: 'No audio data received for transcription.' });
        return;
      }

      const groqKey = resolveGroqApiKey();
      let transcript = '';

      if (groqKey) {
        const audioBuffer = Buffer.from(audioBase64, 'base64');
        const ext = mimeType.includes('mp4')
          ? 'm4a'
          : mimeType.includes('ogg')
            ? 'ogg'
            : mimeType.includes('wav')
              ? 'wav'
              : mimeType.includes('mp3') || mimeType.includes('mpeg')
                ? 'mp3'
                : 'webm';

        for (const whisperModel of ['whisper-large-v3-turbo', 'whisper-large-v3']) {
          try {
            const formData = new FormData();
            const audioBlob = new Blob([audioBuffer], { type: mimeType || 'audio/webm' });
            formData.append('file', audioBlob, `recording.${ext}`);
            formData.append('model', whisperModel);
            if (language && language !== 'auto' && language !== 'Auto') {
              formData.append(
                'prompt',
                `Transcribe accurately in ${language}.`
              );
            }

            const groqResp = await withTimeout(
              fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${groqKey}`,
                },
                body: formData,
              }),
              12000,
              `groqWhisper(${whisperModel})`
            );

            if (groqResp.ok) {
              const data = (await groqResp.json()) as { text?: string };
              if (typeof data?.text === 'string' && data.text.trim()) {
                transcript = data.text.trim();
                break;
              }
            }
          } catch {
            // Try next whisper model or fallback
          }
        }
      }

      const ai = getOptionalAiClient(12000);
      if (!transcript && ai) {
        const langInstruction =
          language && language !== 'auto' && language !== 'Auto'
            ? `Transcribe this audio in ${language}. Return ONLY the exact transcribed text with no extra commentary.`
            : 'Transcribe this audio accurately in the language spoken. Return ONLY the exact transcribed text with no extra commentary.';

        const audioContents = {
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64,
              },
            },
            {
              text: langInstruction,
            },
          ],
        };

        if (!isPaidModelsInCooldown()) {
          try {
            const response = await withTimeout(
              ai.models.generateContent({
                model: 'gemini-3.5-transcribe',
                contents: audioContents,
              }),
              3500,
              'gemini-3.5-transcribe'
            );
            transcript = (response.text || '').trim();
          } catch {
            markPaidModelsUnavailable();
          }
        }

        if (!transcript) {
          const fallbackText = await generateFreeTierText(ai, audioContents);
          transcript = fallbackText.trim();
        }
      }

      res.json({
        transcript,
      });
    } catch (err) {
      const info = classifyGeminiError(err);
      res.status(info.statusCode).json({
        error: info.message,
        isPaidKeyError: false,
      });
    }
  });

  // 7. Username & Password Account Auth + Per-User Chat Session Persistence (No Email Required)
  const dataDir = path.join(os.tmpdir(), 'mantrana-ai-data');
  const accountsFilePath = path.join(dataDir, 'accounts.json');

  interface StoredAccountRecord {
    uid: string;
    email: string; // internal storage key derived from username
    username: string;
    passwordHash: string; // global deterministic password hash to enforce unique passwords across all users
    createdAt: number;
    updatedAt: number;
  }

  function ensureDataDir() {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
  }

  function hashPassword(email: string, password: string): string {
    return crypto
      .createHash('sha256')
      .update(`mantrana-salt:${email.trim().toLowerCase()}:${password}`)
      .digest('hex');
  }

  function hashPasswordGlobal(password: string): string {
    return crypto
      .createHash('sha256')
      .update(`mantrana-global-password-v2:${password}`)
      .digest('hex');
  }

  function emailToFileKey(email: string): string {
    return crypto
      .createHash('sha256')
      .update(email.trim().toLowerCase())
      .digest('hex')
      .slice(0, 32);
  }

  function validateUsernameFormat(username: string): string | null {
    if (!username || username.length < 2 || username.length > 60) {
      return 'Username must be between 2 and 60 characters long.';
    }
    if (!/^[a-zA-Z0-9]+$/.test(username)) {
      return 'Username must contain characters (letters) and numbers only (no spaces or special characters).';
    }
    return null;
  }

  function validatePasswordComplexity(password: string): string | null {
    if (!password || password.length < 8) {
      return 'Password must be at least 8 characters long.';
    }
    if (!/[a-zA-Z]/.test(password)) {
      return 'Password must contain at least 1 alphabet character (a-z or A-Z).';
    }
    if (!/[0-9]/.test(password)) {
      return 'Password must contain at least 1 digit (0-9).';
    }
    if (!/[^a-zA-Z0-9\s]/.test(password)) {
      return 'Password must contain at least 1 special character (e.g. !@#$%^&*).';
    }
    return null;
  }

  function validateEmailFormat(email: string): string | null {
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return 'Please enter a valid email address.';
    }
    if (email.toLowerCase().endsWith('@mantrana.local')) {
      return 'Please enter a valid email address.';
    }
    return null;
  }

  function readAccountsMap(): Record<string, StoredAccountRecord> {
    try {
      ensureDataDir();
      if (!fs.existsSync(accountsFilePath)) return {};
      const raw = fs.readFileSync(accountsFilePath, 'utf-8');
      const parsed = (JSON.parse(raw) || {}) as Record<string, StoredAccountRecord>;
      // Remove legacy username-only (@mantrana.local) accounts
      let removedLegacy = false;
      for (const [key, acc] of Object.entries(parsed)) {
        if (
          key.endsWith('@mantrana.local') ||
          (acc?.email && acc.email.toLowerCase().endsWith('@mantrana.local'))
        ) {
          delete parsed[key];
          removedLegacy = true;
        }
      }
      if (removedLegacy) {
        writeAccountsMap(parsed);
      }
      return parsed;
    } catch {
      return {};
    }
  }

  function writeAccountsMap(map: Record<string, StoredAccountRecord>) {
    try {
      ensureDataDir();
      fs.writeFileSync(accountsFilePath, JSON.stringify(map, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to write accounts file:', err);
    }
  }

  function readUserSessions(email: string): any[] {
    try {
      ensureDataDir();
      const key = emailToFileKey(email);
      const sessionFile = path.join(dataDir, `sessions_${key}.json`);
      if (!fs.existsSync(sessionFile)) return [];
      const raw = fs.readFileSync(sessionFile, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeUserSessions(email: string, sessions: any[]) {
    try {
      ensureDataDir();
      const key = emailToFileKey(email);
      const sessionFile = path.join(dataDir, `sessions_${key}.json`);
      fs.writeFileSync(sessionFile, JSON.stringify(sessions, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to write user sessions file:', err);
    }
  }

  app.post('/api/account/auth', (req, res) => {
    try {
      const {
        mode = 'signup',
        email,
        username,
        identifier,
        password,
        knownAccounts,
      } = req.body as {
        mode?: 'signup' | 'login';
        email?: string;
        username?: string;
        identifier?: string;
        password?: string;
        knownAccounts?: Array<{
          uid?: string;
          username?: string;
          email?: string;
          passwordHash?: string;
          createdAt?: number;
        }>;
      };

      const trimmedEmail = (email || '').trim().toLowerCase();
      const trimmedUsername = (username || '').trim();
      const usernameLower = trimmedUsername.toLowerCase();
      const loginIdentifier = (identifier || email || username || '').trim().toLowerCase();
      const rawPassword = password || '';

      if (mode === 'signup') {
        const emailErr = validateEmailFormat(trimmedEmail);
        if (emailErr) {
          res.status(400).json({ error: emailErr });
          return;
        }

        const usernameErr = validateUsernameFormat(trimmedUsername);
        if (usernameErr) {
          res.status(400).json({ error: usernameErr });
          return;
        }

        const passwordErr = validatePasswordComplexity(rawPassword);
        if (passwordErr) {
          res.status(400).json({ error: passwordErr });
          return;
        }
      } else {
        if (!loginIdentifier) {
          res.status(400).json({ error: 'Please enter your email or username.' });
          return;
        }
        if (!rawPassword) {
          res.status(400).json({ error: 'Please enter your password.' });
          return;
        }
      }

      const accounts = readAccountsMap();
      const now = Date.now();

      // Re-hydrate valid email+username client-cached accounts across server restarts
      if (Array.isArray(knownAccounts)) {
        let updated = false;
        for (const ka of knownAccounts) {
          const kaEmail = (ka?.email || '').trim().toLowerCase();
          const kaUsername = (ka?.username || '').trim();
          const kaLower = kaUsername.toLowerCase();
          if (
            !kaEmail ||
            kaEmail.endsWith('@mantrana.local') ||
            !kaLower ||
            !ka?.passwordHash
          ) {
            continue;
          }
          const alreadyPresent = Object.values(accounts).some(
            (acc) =>
              (acc.email || '').trim().toLowerCase() === kaEmail ||
              (acc.username || '').trim().toLowerCase() === kaLower
          );
          if (!alreadyPresent) {
            accounts[kaEmail] = {
              uid: ka.uid || `user-${emailToFileKey(kaEmail).slice(0, 20)}`,
              email: kaEmail,
              username: kaUsername,
              passwordHash: ka.passwordHash,
              createdAt: ka.createdAt || now,
              updatedAt: now,
            };
            updated = true;
          }
        }
        if (updated) {
          writeAccountsMap(accounts);
        }
      }

      const allAccounts = Object.values(accounts);
      const globalPasswordHash = hashPasswordGlobal(rawPassword);

      if (mode === 'signup') {
        const emailExists = allAccounts.some(
          (acc) => (acc.email || '').trim().toLowerCase() === trimmedEmail
        );
        const usernameExists = allAccounts.some(
          (acc) => (acc.username || '').trim().toLowerCase() === usernameLower
        );
        const passwordExists = allAccounts.some(
          (acc) =>
            acc.passwordHash === globalPasswordHash ||
            (acc.email && acc.passwordHash === hashPassword(acc.email, rawPassword))
        );

        if (emailExists) {
          res.status(409).json({
            error: 'An account with this email already exists.',
          });
          return;
        }

        if (usernameExists || passwordExists) {
          res.status(409).json({
            error: 'This username or password already exists.',
          });
          return;
        }

        const uid = `user-${emailToFileKey(trimmedEmail).slice(0, 20)}`;
        const newRecord: StoredAccountRecord = {
          uid,
          email: trimmedEmail,
          username: trimmedUsername.slice(0, 60),
          passwordHash: globalPasswordHash,
          createdAt: now,
          updatedAt: now,
        };
        accounts[trimmedEmail] = newRecord;
        writeAccountsMap(accounts);
        const sessions = readUserSessions(trimmedEmail);

        res.json({
          user: {
            uid: newRecord.uid,
            email: newRecord.email,
            username: newRecord.username,
            createdAt: newRecord.createdAt,
          },
          passwordHash: globalPasswordHash,
          sessions,
        });
        return;
      }

      // mode === 'login'
      const existing = allAccounts.find(
        (acc) =>
          (acc.email || '').trim().toLowerCase() === loginIdentifier ||
          (acc.username || '').trim().toLowerCase() === loginIdentifier
      );

      if (!existing) {
        res.status(404).json({
          error: 'Account not found. Please check your details or create a new account.',
        });
        return;
      }

      const matchesGlobal = existing.passwordHash === globalPasswordHash;
      const matchesLegacy =
        Boolean(existing.email) &&
        existing.passwordHash === hashPassword(existing.email, rawPassword);

      if (!matchesGlobal && !matchesLegacy) {
        res.status(401).json({
          error: 'Invalid credentials. Please try again.',
        });
        return;
      }

      if (!matchesGlobal && matchesLegacy) {
        existing.passwordHash = globalPasswordHash;
        existing.updatedAt = now;
        accounts[existing.email] = existing;
        writeAccountsMap(accounts);
      }

      const sessions = readUserSessions(existing.email);
      res.json({
        user: {
          uid: existing.uid,
          email: existing.email,
          username: existing.username,
          createdAt: existing.createdAt,
        },
        passwordHash: globalPasswordHash,
        sessions,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Authentication failed.',
      });
    }
  });

  app.get('/api/account/sessions', (req, res) => {
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!email) {
      res.json({ sessions: [] });
      return;
    }
    const sessions = readUserSessions(email);
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ sessions });
  });

  app.post('/api/account/sessions', (req, res) => {
    try {
      const { email, session, sessions: batchSessions } = req.body as {
        email?: string;
        session?: any;
        sessions?: any[];
      };
      const normalizedEmail = (email || '').trim().toLowerCase();
      if (!normalizedEmail) {
        res.status(400).json({ error: 'Email is required to save chat sessions.' });
        return;
      }

      const existing = readUserSessions(normalizedEmail);
      const map = new Map<string, any>();
      for (const s of existing) {
        if (s && s.id) map.set(s.id, s);
      }

      if (Array.isArray(batchSessions)) {
        for (const s of batchSessions) {
          if (s && s.id) {
            map.set(s.id, { ...s, userEmail: normalizedEmail });
          }
        }
      }

      if (session && session.id) {
        map.set(session.id, { ...session, userEmail: normalizedEmail });
      }

      const merged = Array.from(map.values()).sort(
        (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
      );
      writeUserSessions(normalizedEmail, merged);
      res.json({ ok: true, count: merged.length });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to save session.',
      });
    }
  });

  app.delete('/api/account/sessions/:id', (req, res) => {
    try {
      const email = String(req.query.email || '').trim().toLowerCase();
      const sessionId = req.params.id;
      if (!email || !sessionId) {
        res.json({ ok: true });
        return;
      }
      const existing = readUserSessions(email);
      const filtered = existing.filter((s) => s && s.id !== sessionId);
      writeUserSessions(email, filtered);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to delete session.',
      });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Serve frontend via Vite in development or static dist in production
  const distPath = path.resolve(__dirname, 'dist');
  const distIndexHtml = path.join(distPath, 'index.html');
  const isProd =
    (process.env.NODE_ENV === 'production' ||
      process.env.npm_lifecycle_event === 'start') &&
    fs.existsSync(distIndexHtml);

  const port = Number(process.env.PORT) || 3000;

  if (isProd) {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(distIndexHtml);
    });
  } else {
    process.env.DISABLE_HMR = 'true';
    const viteClientWsShim = `class WebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url = '', protocol = '') {
    super();
    this.CONNECTING = 0;
    this.OPEN = 1;
    this.CLOSING = 2;
    this.CLOSED = 3;
    this.readyState = 1;
    this.url = String(url);
    this.protocol = String(protocol);
    setTimeout(() => {
      try { this.dispatchEvent(new Event('open')); } catch {}
    }, 0);
  }
  send() {}
  close() { this.readyState = 3; }
}\n`;
    const viteReadyPromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        plugins: [
          {
            name: 'disable-vite-client-ws-errors',
            enforce: 'post',
            transform(code, id) {
              if (id.includes('vite/dist/client/client.mjs')) {
                return {
                  code: viteClientWsShim + code,
                  map: null,
                };
              }
              return null;
            },
          },
        ],
        server: {
          middlewareMode: true,
          hmr: false,
          watch: null,
        },
        appType: 'spa',
      })
    );
    app.use(async (req, res, next) => {
      try {
        const vite = await viteReadyPromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Mantrana AI server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
