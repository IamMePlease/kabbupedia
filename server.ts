import express, { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer, ViteDevServer } from 'vite';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const port = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '10mb' }));

// Permissive CORS and open crawler headers across all endpoints (no CAPTCHA, bot block, or GET rate limits)
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader(
    'X-Robots-Tag',
    'index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1'
  );
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

function sendHtml(res: Response, status: number, html: string) {
  res.status(status);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

function sendPlain(res: Response, status: number, text: string) {
  res.status(status);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(text);
}

function sendJson(res: Response, status: number, payload: unknown) {
  res.status(status);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}

interface WikiPageData {
  id: string;
  title: string;
  content: string;
  plainText: string;
  categories: string[];
  redirectTo?: string | null;
  updatedAt?: number;
  updatedBy?: string;
}

const pageStore = new Map<string, WikiPageData>();
let lastFetchTs = 0;
let activeFetch: Promise<WikiPageData[]> | null = null;
const CACHE_TTL_MS = 60_000;

function escapeHtml(s: string): string {
  return String(s || '').replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return c;
    }
  });
}

function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)));
}

function stripHtml(html: string): string {
  return decodeEntities(
    (html || '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<\/th>/gi, ': ')
      .replace(/<\/tr>/gi, ' · ')
      .replace(/<\/(p|div|h1|h2|h3|h4|li|td|blockquote|dt|dd)>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\s*·\s*·\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s+'(s|re|ve|ll|d|t|m)\b/gi, "'$1")
    .trim();
}

function extractBodySummary(html: string, fallbackPlain = ''): string {
  const withoutChrome = String(html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<table\b[^>]*class=["'][^"']*\binfobox\b[^"']*["'][^>]*>[\s\S]*?<\/table>/gi, ' ')
    .replace(
      /<(div|p|aside|nav|footer)\b[^>]*class=["'][^"']*\b(toc|tmpl|hatnote|footer|mbox)\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      ' '
    )
    .replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi, ' ')
    .replace(/<h[2-4]\b[^>]*>[\s\S]*?<\/h[2-4]>/gi, ' ');
  const body = stripHtml(withoutChrome).replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
  return body || fallbackPlain;
}

function trimAtWordBoundary(text: string, maxLen: number, suffix = '…'): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  const bounded = lastSpace > Math.floor(maxLen * 0.45) ? cut.slice(0, lastSpace) : cut;
  return bounded.replace(/[,;:\-—\s]+$/, '') + suffix;
}

function splitSentences(text: string): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  // Protect common abbreviations and single-letter initials from splitting mid-sentence
  const masked = clean
    .replace(
      /\b(Dr|Mr|Mrs|Ms|St|Jr|Sr|Prof|Gen|Col|Capt|Lt|Sgt|Rev|Hon|Pres|Gov|Sen|Rep|No|Vol|approx|est|vs|etc|e\.g|i\.e|U\.S|U\.K|A\.D|B\.C)\./gi,
      '$1\u0000'
    )
    .replace(/\b([A-Z])\.(?=\s+[A-Z])/g, '$1\u0000');

  const rawParts = masked.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [masked];
  return rawParts
    .map((s) => s.replace(/\u0000/g, '.').trim())
    .filter(Boolean);
}

function extractLeadProse(html: string, fallbackPlain = ''): string {
  const withoutChrome = String(html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<table\b[^>]*class=["'][^"']*\binfobox\b[^"']*["'][^>]*>[\s\S]*?<\/table>/gi, ' ')
    .replace(
      /<(div|p|aside|nav|footer)\b[^>]*class=["'][^"']*\b(toc|tmpl|hatnote|footer|mbox)\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      ' '
    )
    .replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi, ' ');

  const h2Idx = withoutChrome.search(/<h2\b/i);
  const leadHtml = h2Idx > -1 ? withoutChrome.slice(0, h2Idx) : withoutChrome;
  const leadText = stripHtml(leadHtml).replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
  if (leadText.length >= 30) return leadText;
  return extractBodySummary(html, fallbackPlain);
}

// Extract 1-2 complete opening sentences with zero mid-word truncation
function extractOpeningSentences(
  html: string,
  fallbackPlain = '',
  targetMax = 320
): string {
  const lead = extractLeadProse(html, fallbackPlain);
  if (!lead) return '';
  const sentences = splitSentences(lead);
  if (!sentences.length) return trimAtWordBoundary(lead, targetMax);

  const first = sentences[0];
  if (first.length > targetMax + 140) {
    // Only if a single lead sentence is exceptionally long (>460 chars), trim cleanly at word boundary
    return trimAtWordBoundary(first, targetMax + 60);
  }

  let out = first;
  if (sentences.length > 1 && out.length + 1 + sentences[1].length <= targetMax + 60) {
    out = `${out} ${sentences[1]}`;
  }
  return out;
}

const ENTITY_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'during',
  'after',
  'before',
  'under',
  'over',
  'between',
  'about',
  'through',
  'none',
  'unknown',
  'various',
  'several',
  'multiple',
  'see also',
  'back to top',
  'main page',
  'references',
  'history',
  'overview',
  'background',
  'legacy',
  'trivia',
  'gallery',
  'notes',
  'contents',
  'table of contents',
  'part of',
  'episode',
  'episodes',
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]);

function extractEntitiesAndKeywords(page: WikiPageData, maxItems = 10): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  const titleNorm = page.title.trim().toLowerCase().replace(/^the\s+/, '');

  const addCandidate = (raw: string) => {
    let val = decodeEntities(String(raw || ''))
      .replace(/\[\d+\]/g, '')
      .replace(/[†‡*]+/g, '')
      .replace(/\s*\([^)]*\)\s*/g, (m) => {
        const inner = m.trim().slice(1, -1).trim();
        // Keep short parenthetical alias if helpful, else strip
        if (inner && inner.length <= 28 && !/^\d+$/.test(inner)) return ` (${inner}) `;
        return ' ';
      })
      .replace(/^["'“”‘’•\-–—:\s]+|["'“”‘’•\-–—:.,;\s]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!val || val.length < 2 || val.length > 48) return;
    if (/^\d[\d\s\-–—,.]*$/.test(val)) return;
    const low = val.toLowerCase().replace(/^the\s+/, '');
    if (!low || low === titleNorm || ENTITY_STOPWORDS.has(low) || ENTITY_STOPWORDS.has(val.toLowerCase())) return;
    if (seen.has(low)) return;
    seen.add(low);
    items.push(val);
  };

  const html = String(page.content || '');

  // 1. Subtitle / alternate name row in infobox (e.g., <td class="sub">Abu Fanous (true name)</td>)
  const subMatches = html.match(/<td\b[^>]*class=["'][^"']*\bsub\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi) || [];
  for (const sm of subMatches) {
    const inner = stripHtml(sm).replace(/\((true name|alias|formerly)\)/gi, '').trim();
    for (const seg of inner.split(/[;/|]+/)) {
      if (!/^part of /i.test(seg.trim())) addCandidate(seg);
    }
  }

  // 2. Structured infobox rows matching entities (aliases, locations, belligerents, commanders, factions, office)
  const keyFieldRe =
    /(alias|true name|other name|known as|nickname|location|place|region|territory|capital|belligerent|faction|side|commander|leader|character|participant|target|office|origin|affiliation|part of|preceded|followed|creator|member|species|organization|campaign|theater)/i;
  const trMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const tr of trMatches) {
    const thM = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(tr);
    const tdM = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(tr);
    if (!thM || !tdM) continue;
    const label = stripHtml(thM[1]);
    if (!keyFieldRe.test(label)) continue;

    // Prioritize links inside the cell
    const cellLinks = tdM[1].match(/<a\b[^>]*>([\s\S]*?)<\/a>/gi) || [];
    for (const ln of cellLinks) {
      addCandidate(stripHtml(ln));
    }

    // Split cell breaks into individual entity phrases
    const preparedCell = tdM[1]
      .replace(/<br\s*\/?>/gi, '|')
      .replace(/<\/(li|p|div)>/gi, '|');
    const cleanCell = stripHtml(preparedCell);
    for (const seg of cleanCell.split(/[|;•·]+/)) {
      const s = seg.trim();
      if (s.includes(',') && s.length > 35) {
        for (const sub of s.split(',')) addCandidate(sub);
      } else {
        addCandidate(s);
      }
    }
    if (items.length >= maxItems) break;
  }

  // 3. Linked Wiki Entities (<a ...>Name</a>) in body and hatnotes
  if (items.length < maxItems) {
    const linkMatches = html.match(/<a\b[^>]*>([\s\S]*?)<\/a>/gi) || [];
    for (const lm of linkMatches) {
      if (/class=["'][^"']*anchor-link/i.test(lm)) continue;
      if (/href=["']#/i.test(lm) && !/href=["']#\//i.test(lm)) continue;
      const txt = stripHtml(lm);
      if (txt && !/^back to top$/i.test(txt)) addCandidate(txt);
      if (items.length >= maxItems) break;
    }
  }

  // 4. Bolded terms in lead paragraphs (often aliases or key factions/characters)
  if (items.length < maxItems) {
    const leadHtml = html.split(/<h2\b/i)[0] || html;
    const boldMatches = leadHtml.match(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi) || [];
    for (const bm of boldMatches) {
      addCandidate(stripHtml(bm));
      if (items.length >= maxItems) break;
    }
  }

  // 5. Fallback: multi-word proper-noun phrases in plainText (characters, locations, factions)
  if (items.length < 6) {
    const properRe = /\b([A-Z][a-zA-Z0-9'-]+(?:\s+(?:of|the|in|de|al-|von)?\s*[A-Z][a-zA-Z0-9'-]+){1,3})\b/g;
    let pm: RegExpExecArray | null;
    const plain = page.plainText || stripHtml(html);
    while ((pm = properRe.exec(plain)) !== null && items.length < maxItems) {
      addCandidate(pm[1]);
    }
  }

  // 6. Include article categories if still room
  for (const cat of page.categories) {
    if (items.length >= maxItems) break;
    addCandidate(cat);
  }

  return items.slice(0, maxItems);
}

function resolveCanonicalHashTarget(rawTarget: string): string {
  let decoded = rawTarget;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    // keep raw
  }
  const low = decoded.trim().toLowerCase();
  if (!low || low === 'main') return '/wiki';
  if (low === 'special:categories') return '/wiki/categories';
  if (/^category:/i.test(decoded)) {
    return `/wiki/category/${encodeURIComponent(decoded.slice(9).trim())}`;
  }
  const resolved = resolveWithRedirect(decoded);
  const slug = resolved ? resolved.id : decoded;
  return `/wiki/${encodeURIComponent(slug)}`;
}

function rewriteHashLinksForSsr(html: string): string {
  return String(html || '')
    .replace(/href=["']#\/Category:([^"'/#]+)["']/gi, (_m, cat) => {
      let decoded = cat;
      try {
        decoded = decodeURIComponent(cat);
      } catch {
        // keep
      }
      return `href="/wiki/category/${encodeURIComponent(decoded)}"`;
    })
    .replace(/href=["']#\/([^"'/#]+)(?:\/([^"']+))?["']/gi, (_m, id, sec) => {
      const targetUrl = resolveCanonicalHashTarget(id);
      const hash = sec ? `#${encodeURIComponent(decodeURIComponent(sec))}` : '';
      return `href="${targetUrl}${hash}"`;
    })
    .replace(
      /<a\b([^>]*\bclass=["'][^"']*\bred\b[^"']*["'][^>]*)\bhref=["']#["']([^>]*)>([\s\S]*?)<\/a>/gi,
      (_m, before, after, label) => {
        const cleanLabel = stripHtml(label);
        return `<a${before}href="/wiki?q=${encodeURIComponent(cleanLabel)}"${after}>${label}</a>`;
      }
    )
    .replace(
      /<a\b([^>]*)\bhref=["']#["']([^>]*\bclass=["'][^"']*\bred\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi,
      (_m, before, after, label) => {
        const cleanLabel = stripHtml(label);
        return `<a${before}href="/wiki?q=${encodeURIComponent(cleanLabel)}"${after}>${label}</a>`;
      }
    );
}

function htmlToMarkdown(html: string): string {
  let out = String(html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<a[^>]*class=["'][^"']*anchor-link[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, '');

  // Convert infobox/table rows cleanly (preserving <br> breaks inside cells)
  out = out.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_m, inner) => {
    const cells: string[] = [];
    const cellRe = /<(th|td)[^>]*>([\s\S]*?)<\/\1>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(inner)) !== null) {
      const prepared = cm[2]
        .replace(/<br\s*\/?>/gi, '; ')
        .replace(/<\/div>|<\/li>|<\/p>/gi, '; ');
      const txt = stripHtml(prepared)
        .replace(/(?:;\s*){2,}/g, '; ')
        .replace(/^;\s*|;\s*$/g, '')
        .trim();
      if (txt) cells.push(txt);
    }
    if (!cells.length) return '';
    if (cells.length === 1) return `\n### ${cells[0]}\n`;
    return `\n- **${cells[0]}**: ${cells.slice(1).join(' | ')}`;
  });

  out = out
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_m, c) => `\n\n# ${stripHtml(c)}\n\n`)
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_m, c) => `\n\n## ${stripHtml(c)}\n\n`)
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_m, c) => `\n\n### ${stripHtml(c)}\n\n`)
    .replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, (_m, c) => `\n\n#### ${stripHtml(c)}\n\n`)
    .replace(/<(ul|ol)[^>]*>/gi, '\n')
    .replace(/<\/(ul|ol)>/gi, '\n\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, c) => `\n- ${stripHtml(c)}`)
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, c) => `\n\n> ${stripHtml(c)}\n\n`)
    .replace(/<a[^>]+href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => {
      const cleanTxt = stripHtml(txt);
      if (!cleanTxt) return '';
      if (!href || href === '#') return cleanTxt;
      let cleanHref = href;
      if (href.startsWith('#/')) {
        const parts = href.slice(2).split('/');
        cleanHref = resolveCanonicalHashTarget(parts[0] || '');
        if (parts[1]) cleanHref += `#${parts[1]}`;
      }
      return `[${cleanTxt}](${cleanHref})`;
    })
    .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, c) => `**${stripHtml(c)}**`)
    .replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, c) => `*${stripHtml(c)}*`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|table)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  out = decodeEntities(out)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return out;
}

function normalizeInfoboxHtml(html: string): string {
  return String(html || '').replace(
    /(<table\b[^>]*class=["'][^"']*\binfobox\b[^"']*["'][^>]*>)([\s\S]*?)(<\/table>)/gi,
    (_m, openTag, inner, closeTag) => {
      const rows = inner.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi);
      if (!rows || !rows.length) return openTag + inner + closeTag;

      const rowColSpan = (cells: string[]) =>
        cells.reduce((acc, c) => {
          const cm = /\bcolspan\s*=\s*["']?(\d+)/i.exec(c);
          return acc + Math.max(1, cm ? parseInt(cm[1], 10) || 1 : 1);
        }, 0);

      let maxCols = 0;
      for (const r of rows) {
        const cells = r.match(/<(th|td)\b[^>]*>[\s\S]*?<\/\1>/gi) || [];
        if (cells.length >= 2) {
          maxCols = Math.max(maxCols, rowColSpan(cells));
        }
      }
      if (maxCols < 1) {
        for (const r of rows) {
          const cells = r.match(/<(th|td)\b[^>]*>[\s\S]*?<\/\1>/gi) || [];
          maxCols = Math.max(maxCols, rowColSpan(cells));
        }
      }
      if (maxCols <= 1) return openTag + inner + closeTag;

      const setColspan = (cellHtml: string, span: number) => {
        if (/\bcolspan\s*=\s*["']?\d+["']?/i.test(cellHtml)) {
          return cellHtml.replace(/\bcolspan\s*=\s*["']?\d+["']?/i, `colspan="${span}"`);
        }
        return cellHtml.replace(/^<(th|td)\b/i, `<$1 colspan="${span}"`);
      };

      let updatedInner = inner;
      for (const r of rows) {
        const cells = r.match(/<(th|td)\b[^>]*>[\s\S]*?<\/\1>/gi) || [];
        if (!cells.length) continue;
        let newRow = r;
        if (cells.length === 1) {
          newRow = r.replace(cells[0], setColspan(cells[0], maxCols));
        } else {
          const sum = rowColSpan(cells);
          if (sum < maxCols) {
            const last = cells[cells.length - 1];
            const cm = /\bcolspan\s*=\s*["']?(\d+)/i.exec(last);
            const cur = Math.max(1, cm ? parseInt(cm[1], 10) || 1 : 1);
            const idx = r.lastIndexOf(last);
            if (idx > -1) {
              newRow =
                r.slice(0, idx) + setColspan(last, cur + (maxCols - sum)) + r.slice(idx + last.length);
            }
          }
        }
        if (newRow !== r) {
          updatedInner = updatedInner.replace(r, newRow);
        }
      }
      return openTag + updatedInner + closeTag;
    }
  );
}

function slugify(s: string): string {
  return String(s || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function alphaNorm(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function detectRedirect(html: string): string | null {
  const plain = stripHtml(html).slice(0, 200);
  const m = /^\s*#REDIRECT\s*:?\s*\[?\[?([^\]\n]+?)\]?\]?\s*$/i.exec(plain);
  return m ? m[1].trim() : null;
}

function getBaseUrl(req: Request): string {
  const rawHost = String(req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim();
  if (rawHost) {
    const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const isLocalHost = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(rawHost);
    const proto = rawProto || (isLocalHost ? req.protocol || 'http' : 'https');
    return `${proto}://${rawHost}`;
  }
  const envUrl = process.env.APP_URL;
  if (envUrl && envUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }
  return `http://localhost:${port}`;
}

function isScraperClient(req: Request): boolean {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua.trim()) return true;
  return /bot\b|crawler|spider|slurp|gpt|chatgpt|oai-searchbot|claude|anthropic|perplexity|google-extended|googleother|google-inspectiontool|gemini|vertex|applebot|meta-external|facebookexternalhit|bytespider|ccbot|diffbot|firecrawl|jina|exa\b|youbot|duckassist|curl|wget|python|httpx|aiohttp|requests|urllib|scrapy|beautifulsoup|node-fetch|undici|axios|got\/|go-http-client|okhttp|java\/|ruby|php\/|lynx|w3m|links\s|feedfetcher|archive\.org/i.test(
    ua
  );
}

function wantsFormat(req: Request): 'json' | 'markdown' | 'text' | 'ssr' | 'html' {
  const qFmt = String(req.query.format || '').trim().toLowerCase();
  if (qFmt === 'json') return 'json';
  if (qFmt === 'md' || qFmt === 'markdown') return 'markdown';
  if (qFmt === 'txt' || qFmt === 'text' || qFmt === 'raw') return 'text';
  if (qFmt === 'ssr' || qFmt === 'static') return 'ssr';

  const accept = String(req.headers.accept || '').toLowerCase();
  if (accept.includes('application/json') && !accept.includes('text/html')) return 'json';
  if (accept.includes('text/markdown') && !accept.includes('text/html')) return 'markdown';
  if (accept.includes('text/plain') && !accept.includes('text/html')) return 'text';
  return 'html';
}

// Fetch all pages from Firebase Firestore REST API (handling pagination)
async function fetchFirestorePages(): Promise<WikiPageData[]> {
  if (activeFetch) return activeFetch;

  activeFetch = (async () => {
    try {
      const freshIds = new Set<string>();
      let pageToken = '';
      let guard = 0;

      do {
        const url =
          'https://firestore.googleapis.com/v1/projects/trips-wiki/databases/(default)/documents/pages?pageSize=200' +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) break;
        const data = (await res.json()) as any;
        const docs = Array.isArray(data.documents) ? data.documents : [];

        for (const doc of docs) {
          const id = doc.name?.split('/').pop() || '';
          if (!id) continue;
          const f = doc.fields || {};
          const deleted = f.deleted?.booleanValue || false;
          if (deleted) {
            pageStore.delete(id);
            continue;
          }

          const title = f.title?.stringValue || id;
          const current = f.current?.stringValue || '';
          const searchText = current ? stripHtml(current) : f.searchText?.stringValue || '';
          const catArray =
            f.categories?.arrayValue?.values?.map((v: any) => v.stringValue).filter(Boolean) || [];
          const redirectTo = f.redirectTo?.stringValue || null;

          freshIds.add(id);
          pageStore.set(id, {
            id,
            title,
            content: current,
            plainText: searchText,
            categories: catArray,
            redirectTo,
            updatedAt: f.updatedAt?.integerValue ? Number(f.updatedAt.integerValue) : undefined,
            updatedBy: f.updatedBy?.stringValue,
          });
        }

        pageToken = data.nextPageToken || '';
        guard++;
      } while (pageToken && guard < 20);

      if (freshIds.size > 0) {
        lastFetchTs = Date.now();
      }
    } catch (err) {
      console.warn('Firestore fetch failed, relying on in-memory store:', err);
    } finally {
      activeFetch = null;
    }
    return Array.from(pageStore.values());
  })();

  return activeFetch;
}

async function ensurePagesLoaded(forceRefresh = false): Promise<WikiPageData[]> {
  const stale = Date.now() - lastFetchTs > CACHE_TTL_MS;
  if (forceRefresh || pageStore.size === 0 || stale) {
    await fetchFirestorePages();
  }
  return Array.from(pageStore.values()).sort((a, b) => a.title.localeCompare(b.title));
}

function resolvePage(rawId: string): WikiPageData | undefined {
  let raw = String(rawId || '').trim();
  if (!raw) return undefined;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep raw if malformed URI
  }
  raw = raw.replace(/\.(html?|txt|md|json)$/i, '').replace(/_/g, ' ').trim();
  const direct = pageStore.get(raw) || pageStore.get(raw.replace(/\s+/g, '-'));
  if (direct) return direct;

  const lower = raw.toLowerCase();
  const sl = slugify(raw);
  const an = alphaNorm(raw);
  for (const p of pageStore.values()) {
    if (p.id.toLowerCase() === lower) return p;
    if (p.title.trim().toLowerCase() === lower) return p;
    if (sl && (slugify(p.id) === sl || slugify(p.title) === sl)) return p;
    if (an && (alphaNorm(p.id) === an || alphaNorm(p.title) === an)) return p;
  }
  return undefined;
}

function resolveWithRedirect(rawId: string): WikiPageData | undefined {
  let page = resolvePage(rawId);
  let hops = 0;
  while (page && hops < 4) {
    const rd = (page.redirectTo || '').trim() || detectRedirect(page.content);
    if (!rd) break;
    const next = resolvePage(rd);
    if (!next || next.id === page.id) break;
    page = next;
    hops++;
  }
  return page;
}

// Keep every /llms-full-<n>.txt chunk strictly under 35 KB (35,840 bytes; target <= 33,000 bytes)
const MAX_LLMS_CHUNK_BYTES = 32_500;
const CHUNK_HEADER_RESERVE_BYTES = 900;

interface LlmsChunk {
  part: number;
  titles: string[];
  articleIds: string[];
  bodyBlocks: string[];
  text: string;
  byteLength: number;
}

function formatLlmsArticleBlock(p: WikiPageData, base: string): string {
  const mdBody = htmlToMarkdown(p.content) || p.plainText;
  const entities = extractEntitiesAndKeywords(p);
  const lines: string[] = [
    `# ${p.title}`,
    `Slug: ${p.id}`,
    `URL: ${base}/wiki/${encodeURIComponent(p.id)}`,
    `Raw: ${base}/raw/${encodeURIComponent(p.id)}`,
  ];
  if (p.categories.length) lines.push(`Categories: ${p.categories.join(', ')}`);
  if (entities.length) lines.push(`Entities: ${entities.join(', ')}`);
  if (p.updatedAt) lines.push(`Updated: ${new Date(p.updatedAt).toISOString()}`);
  lines.push('', mdBody, '', '-'.repeat(72), '');
  return lines.join('\n');
}

function splitOversizedBlock(block: string, maxBodyBytes: number): string[] {
  const lines = block.split('\n');
  const parts: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
    if (current.length > 0 && currentBytes + lineBytes > maxBodyBytes) {
      parts.push(current.join('\n'));
      current = [];
      currentBytes = 0;
    }
    if (lineBytes > maxBodyBytes) {
      // Split unusually long single line on whitespace
      let remaining = line;
      while (Buffer.byteLength(remaining, 'utf8') > maxBodyBytes) {
        let cut = remaining.slice(0, Math.floor(maxBodyBytes * 0.8));
        const sp = cut.lastIndexOf(' ');
        if (sp > 40) cut = cut.slice(0, sp);
        parts.push(cut);
        remaining = remaining.slice(cut.length).trimStart();
      }
      if (remaining) {
        current.push(remaining);
        currentBytes += Buffer.byteLength(remaining + '\n', 'utf8');
      }
    } else {
      current.push(line);
      currentBytes += lineBytes;
    }
  }
  if (current.length) parts.push(current.join('\n'));
  return parts;
}

function buildLlmsChunks(pages: WikiPageData[], base: string, navQuerySuffix = ''): LlmsChunk[] {
  const maxBodyBytes = MAX_LLMS_CHUNK_BYTES - CHUNK_HEADER_RESERVE_BYTES;
  const rawBuckets: { titles: string[]; articleIds: string[]; bodyBlocks: string[] }[] = [];

  let curTitles: string[] = [];
  let curIds: string[] = [];
  let curBlocks: string[] = [];
  let curBytes = 0;

  const flushBucket = () => {
    if (!curBlocks.length) return;
    rawBuckets.push({ titles: curTitles, articleIds: curIds, bodyBlocks: curBlocks });
    curTitles = [];
    curIds = [];
    curBlocks = [];
    curBytes = 0;
  };

  for (const p of pages) {
    const block = formatLlmsArticleBlock(p, base);
    const blockBytes = Buffer.byteLength(block, 'utf8');

    if (blockBytes > maxBodyBytes) {
      flushBucket();
      const subBlocks = splitOversizedBlock(block, maxBodyBytes);
      subBlocks.forEach((sb, idx) => {
        rawBuckets.push({
          titles: [`${p.title} (part ${idx + 1}/${subBlocks.length})`],
          articleIds: [p.id],
          bodyBlocks: [sb],
        });
      });
      continue;
    }

    if (curBlocks.length > 0 && curBytes + blockBytes + 1 > maxBodyBytes) {
      flushBucket();
    }
    curTitles.push(p.title);
    curIds.push(p.id);
    curBlocks.push(block);
    curBytes += blockBytes + 1;
  }
  flushBucket();

  if (rawBuckets.length === 0) {
    rawBuckets.push({ titles: [], articleIds: [], bodyBlocks: ['No articles matched.\n'] });
  }

  const totalParts = rawBuckets.length;
  return rawBuckets.map((bucket, idx) => {
    const part = idx + 1;
    const navParts: string[] = [];
    if (part > 1) navParts.push(`Previous: ${base}/llms-full-${part - 1}.txt${navQuerySuffix}`);
    if (part < totalParts) navParts.push(`Next: ${base}/llms-full-${part + 1}.txt${navQuerySuffix}`);
    navParts.push(`Index: ${base}/llms.txt`);
    const navLine = navParts.join(' | ');

    const uniqueCount = new Set(bucket.articleIds).size;
    const headerLines = [
      `# Kabbupedia — Encyclopedia Export Part ${part} of ${totalParts} (${uniqueCount} article${uniqueCount === 1 ? '' : 's'})`,
      `Source: ${base}/wiki`,
      `JSON API: ${base}/api/wiki/export`,
      navLine,
      '',
      '='.repeat(72),
      '',
    ];

    const fullText = [...headerLines, ...bucket.bodyBlocks, navLine, ''].join('\n');
    return {
      part,
      titles: bucket.titles,
      articleIds: bucket.articleIds,
      bodyBlocks: bucket.bodyBlocks,
      text: fullText,
      byteLength: Buffer.byteLength(fullText, 'utf8'),
    };
  });
}

// Initial background fetch
fetchFirestorePages().catch(() => {});

// Sync pages endpoint: Client pushes loaded/edited Firestore articles to the server
app.post('/api/wiki/sync', (req: Request, res: Response) => {
  const { pages } = req.body;
  if (Array.isArray(pages)) {
    for (const p of pages) {
      if (!p.id) continue;
      const existing = pageStore.get(p.id);
      const content =
        p.content && String(p.content).trim() ? String(p.content) : existing?.content || '';
      const plainText =
        p.plainText && String(p.plainText).trim()
          ? String(p.plainText)
          : stripHtml(content) || existing?.plainText || '';

      pageStore.set(p.id, {
        id: p.id,
        title: p.title || existing?.title || p.id,
        content,
        plainText,
        categories: Array.isArray(p.categories) ? p.categories : existing?.categories || [],
        redirectTo: p.redirectTo ?? existing?.redirectTo ?? null,
        updatedAt: p.updatedAt ?? existing?.updatedAt,
        updatedBy: p.updatedBy ?? existing?.updatedBy,
      });
    }
    lastFetchTs = Date.now();
  }
  sendJson(res, 200, { success: true, count: pageStore.size });
});

// robots.txt: Welcome all search engines, crawlers, and AI browsing agents
app.get('/robots.txt', (req: Request, res: Response) => {
  const base = getBaseUrl(req);
  const bots = [
    '*',
    'Googlebot',
    'OAI-SearchBot',
    'GPTBot',
    'ChatGPT-User',
    'ClaudeBot',
    'Claude-Web',
    'Anthropic-AI',
    'PerplexityBot',
    'Perplexity-User',
    'Google-Extended',
    'GoogleOther',
    'Bingbot',
    'Applebot',
    'Applebot-Extended',
    'Meta-ExternalAgent',
    'Meta-ExternalFetcher',
    'Amazonbot',
    'DuckAssistBot',
    'CCBot',
    'ia_archiver',
  ];
  const rules = bots.flatMap((ua) => [`User-agent: ${ua}`, 'Allow: /', '']);
  const txt = [
    '# Kabbupedia is openly crawlable and scrapeable by everyone, including search engines and AI agents.',
    ...rules,
    `Sitemap: ${base}/sitemap.xml`,
    `# LLMs Directory: ${base}/llms.txt`,
    `# Chunked Full Text Dumps (<35KB each): ${base}/llms-full-1.txt`,
    `# Search API: ${base}/api/wiki/search?q=QUERY`,
    `# JSON Export: ${base}/api/wiki/export`,
    `# OpenAPI Spec: ${base}/openapi.json`,
    '',
  ].join('\n');
  sendPlain(res, 200, txt);
});

// OpenSearch XML for browser & crawler search discovery
app.get('/opensearch.xml', (req: Request, res: Response) => {
  const base = getBaseUrl(req);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Kabbupedia</ShortName>
  <Description>Search Kabbupedia, the free encyclopedia of the Trips series and the Kabbuist world.</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Url type="text/html" method="get" template="${escapeHtml(base)}/wiki?q={searchTerms}" />
  <Url type="application/json" method="get" template="${escapeHtml(base)}/api/wiki/search?q={searchTerms}" />
</OpenSearchDescription>`;
  res.status(200);
  res.setHeader('Content-Type', 'application/opensearchdescription+xml; charset=utf-8');
  res.send(xml);
});

// OpenAPI 3.1 specification so AI agents and scripts can discover all endpoints automatically
app.get(['/openapi.json', '/.well-known/openapi.json'], (req: Request, res: Response) => {
  const base = getBaseUrl(req);
  sendJson(res, 200, {
    openapi: '3.1.0',
    info: {
      title: 'Kabbupedia Open Read & Scrape API',
      version: '1.1.0',
      description:
        'Public, unauthenticated read-only endpoints for reading, searching, and exporting all Kabbupedia encyclopedia articles in HTML, plain text / Markdown, NDJSON, or JSON without JavaScript.',
    },
    servers: [{ url: base }],
    paths: {
      '/wiki': {
        get: {
          summary:
            'Browse or filter static HTML directory (supports ?q=, ?category=, ?format=json|txt|md)',
          responses: { '200': { description: 'HTML/plain-text/JSON article directory' } },
        },
      },
      '/wiki/categories': {
        get: {
          summary: 'List all categories in Kabbupedia with article counts',
          responses: { '200': { description: 'HTML categories index' } },
        },
      },
      '/wiki/category/{category}': {
        get: {
          summary: 'Browse all articles belonging to a specific category',
          parameters: [{ name: 'category', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'HTML category article listing' } },
        },
      },
      '/wiki/{id}': {
        get: {
          summary:
            'Read a single full article in SSR HTML (supports .txt, .md, .json extensions or ?format=txt|md|json)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Full un-truncated article content' } },
        },
      },
      '/raw/{id}': {
        get: {
          summary: 'Get clean plain text / Markdown for a single article (text/plain; charset=utf-8)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Plain text article content' } },
        },
      },
      '/llms.txt': {
        get: {
          summary:
            'Plain-text index of all articles with opening sentences, entities/keywords, and <35KB chunked dump URLs',
          responses: { '200': { description: 'Plain-text LLM directory' } },
        },
      },
      '/llms-full-{part}.txt': {
        get: {
          summary: 'Paginated plain-text chunk guaranteed under 35KB each (starting at part 1)',
          parameters: [{ name: 'part', in: 'path', required: true, schema: { type: 'integer' } }],
          responses: { '200': { description: 'Plain-text chunk (<35KB)' } },
        },
      },
      '/api/wiki/search': {
        get: {
          summary:
            'Search full article text, titles, categories, and entities by keyword (supports ?q=, ?limit=, ?full=1)',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 15 } },
            { name: 'full', in: 'query', schema: { type: 'string', enum: ['0', '1'] } },
          ],
          responses: {
            '200': {
              description:
                'Matching slugs, titles, focused snippets, entities, and direct /wiki/<slug> and /raw/<slug> URLs',
            },
          },
        },
      },
      '/api/wiki/pages': {
        get: {
          summary: 'List all article metadata, entities, and opening summaries',
          responses: { '200': { description: 'JSON page index' } },
        },
      },
      '/api/wiki/page/{id}': {
        get: {
          summary: 'Get a single article in JSON with HTML, plainText, markdown, and entities',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Full article JSON' } },
        },
      },
      '/api/wiki/export': {
        get: {
          summary:
            'Export articles in JSON or NDJSON (supports ?page=, ?limit=, ?category=, ?q=, ?ids=, ?include=markdown,plainText,content, ?format=ndjson)',
          responses: { '200': { description: 'Export payload' } },
        },
      },
    },
  });
});

// sitemap.xml: Dynamic XML sitemap listing /, /wiki, /llms.txt, chunks, categories, and every /wiki/<slug> + /raw/<slug> with <lastmod>
app.get('/sitemap.xml', async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  const base = getBaseUrl(req);
  const chunks = buildLlmsChunks(pages, base);

  const latestTs = pages.reduce((max, p) => (p.updatedAt && p.updatedAt > max ? p.updatedAt : max), 0);
  const siteLastMod = new Date(latestTs || Date.now()).toISOString();
  const categories = Array.from(
    new Set(pages.flatMap((p) => p.categories).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  const urls: string[] = [
    `<url><loc>${escapeHtml(base)}/</loc><lastmod>${siteLastMod}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`,
    `<url><loc>${escapeHtml(base)}/wiki</loc><lastmod>${siteLastMod}</lastmod><changefreq>daily</changefreq><priority>0.9</priority></url>`,
    `<url><loc>${escapeHtml(base)}/wiki/categories</loc><lastmod>${siteLastMod}</lastmod><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
    `<url><loc>${escapeHtml(base)}/llms.txt</loc><lastmod>${siteLastMod}</lastmod><changefreq>daily</changefreq><priority>0.9</priority></url>`,
    `<url><loc>${escapeHtml(base)}/llms-full.txt</loc><lastmod>${siteLastMod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`,
  ];

  for (const c of chunks) {
    urls.push(
      `<url><loc>${escapeHtml(base)}/llms-full-${c.part}.txt</loc><lastmod>${siteLastMod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`
    );
  }

  for (const cat of categories) {
    urls.push(
      `<url><loc>${escapeHtml(base)}/wiki/category/${encodeURIComponent(cat)}</loc><lastmod>${siteLastMod}</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>`
    );
  }

  for (const p of pages) {
    const lastmod = `<lastmod>${new Date(p.updatedAt || latestTs || Date.now()).toISOString()}</lastmod>`;
    urls.push(
      `<url><loc>${escapeHtml(base)}/wiki/${encodeURIComponent(p.id)}</loc>${lastmod}<changefreq>weekly</changefreq><priority>0.8</priority></url>`
    );
    urls.push(
      `<url><loc>${escapeHtml(base)}/raw/${encodeURIComponent(p.id)}</loc>${lastmod}<changefreq>weekly</changefreq><priority>0.7</priority></url>`
    );
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`;
  res.status(200);
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.send(xml);
});

function buildLlmsTxt(pages: WikiPageData[], base: string): string {
  const chunks = buildLlmsChunks(pages, base);
  const totalParts = chunks.length;
  const chunkLinks = chunks.map((c) => {
    const uniqueTitles = Array.from(new Set(c.titles));
    const kb = (c.byteLength / 1024).toFixed(1);
    const preview =
      uniqueTitles.length <= 2
        ? uniqueTitles.join(', ')
        : `${uniqueTitles[0]} … ${uniqueTitles[uniqueTitles.length - 1]}`;
    return `- Part ${c.part}/${totalParts} (${uniqueTitles.length} articles, ${kb} KB, ${preview}): ${base}/llms-full-${c.part}.txt`;
  });

  const lines: string[] = [
    '# Kabbupedia',
    '',
    '> The free, openly accessible encyclopedia of the Trips series and the Kabbuist world.',
    '',
    'All Kabbupedia content is public, CORS-open, and readable without JavaScript, login, CAPTCHA, or rate limits:',
    `- Full-Text Search API (GET JSON, searches body/title/entities, add &full=1 for full markdown): ${base}/api/wiki/search?q=QUERY`,
    `- Static HTML Directory (all articles): ${base}/wiki`,
    `- Category Index (HTML): ${base}/wiki/categories`,
    `- Individual Article HTML: ${base}/wiki/<slug>`,
    `- Individual Article Plain Text / Markdown: ${base}/raw/<slug>`,
    `- Individual Article JSON: ${base}/api/wiki/page/<slug>`,
    `- Paginated Index JSON: ${base}/api/wiki/pages`,
    `- Filtered / Paginated JSON Export: ${base}/api/wiki/export?page=1&limit=15&include=markdown`,
    `- Streaming NDJSON Export: ${base}/api/wiki/export.ndjson`,
    `- Complete Single-File Text Dump (${pages.length} articles): ${base}/llms-full.txt`,
    `- OpenAPI Specification: ${base}/openapi.json`,
    `- XML Sitemap: ${base}/sitemap.xml`,
    '',
    `## Chunked Full-Text Dumps (<35 KB per file, safe for single-fetch LLM agents)`,
    ...chunkLinks,
    '',
    `## Articles (${pages.length})`,
    '',
  ];

  for (const p of pages) {
    const cats = p.categories.length ? ` | Categories: ${p.categories.join(', ')}` : '';
    const entities = extractEntitiesAndKeywords(p, 8);
    const entityStr = entities.length ? ` | Entities: ${entities.join(', ')}` : '';
    const opening = extractOpeningSentences(p.content, p.plainText, 300);
    lines.push(
      `- [${p.title}](${base}/wiki/${encodeURIComponent(p.id)}) | [Raw](${base}/raw/${encodeURIComponent(p.id)}) | [JSON](${base}/api/wiki/page/${encodeURIComponent(p.id)})${cats}${entityStr} — ${opening}`
    );
  }

  return lines.join('\n');
}

// llms.txt: Standard plain-text directory for LLMs, AI browsing agents, and scrapers
app.get(['/llms.txt', '/.well-known/llms.txt'], async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  const base = getBaseUrl(req);
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendPlain(res, 200, buildLlmsTxt(pages, base));
});

function filterPagesByQuery(req: Request, allPages: WikiPageData[]): WikiPageData[] {
  const catFilter = String(req.query.category || '').trim().toLowerCase();
  const qFilter = String(req.query.q || '').trim().toLowerCase();
  const idsParam = String(req.query.ids || '').trim();

  let filtered = allPages;
  if (idsParam) {
    const wanted = new Set(
      idsParam
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    filtered = filtered.filter((p) => wanted.has(p.id.toLowerCase()));
  }
  if (catFilter) {
    filtered = filtered.filter((p) =>
      p.categories.some((c) => c.toLowerCase() === catFilter)
    );
  }
  if (qFilter) {
    filtered = filtered.filter(
      (p) => p.title.toLowerCase().includes(qFilter) || p.plainText.toLowerCase().includes(qFilter)
    );
  }
  return filtered;
}

function renderLlmsFullResponse(
  req: Request,
  res: Response,
  allPages: WikiPageData[],
  explicitPart?: number
) {
  const base = getBaseUrl(req);
  const filtered = filterPagesByQuery(req, allPages);

  const rawPart =
    explicitPart ??
    (req.query.part || req.query.page ? Number(req.query.part || req.query.page) : 0);

  res.setHeader('Cache-Control', 'public, max-age=60');

  if (rawPart > 0) {
    const hasExplicitLimit = Boolean(req.query.limit);
    if (!hasExplicitLimit) {
      const chunks = buildLlmsChunks(filtered, base);
      const partIdx = Math.floor(rawPart);
      if (partIdx < 1 || partIdx > chunks.length) {
        sendPlain(
          res,
          404,
          `Dump part ${partIdx} not found. Available parts: 1..${chunks.length}. See ${base}/llms.txt\n`
        );
        return;
      }
      sendPlain(res, 200, chunks[partIdx - 1].text);
      return;
    }

    // Explicit ?limit= override for /llms-full.txt?part=N&limit=M
    const rawLimit = Number(req.query.limit) || 5;
    const limit = Math.min(20, Math.max(1, rawLimit));
    const totalParts = Math.max(1, Math.ceil(filtered.length / limit));
    const part = Math.min(totalParts, Math.max(1, Math.floor(rawPart)));
    const startIdx = (part - 1) * limit;
    const selected = filtered.slice(startIdx, startIdx + limit);
    const navParts: string[] = [];
    if (part > 1) navParts.push(`Previous: ${base}/llms-full.txt?part=${part - 1}&limit=${limit}`);
    if (part < totalParts)
      navParts.push(`Next: ${base}/llms-full.txt?part=${part + 1}&limit=${limit}`);
    navParts.push(`Index: ${base}/llms.txt`);
    const navLine = navParts.join(' | ');
    const sections = [
      `# Kabbupedia — Encyclopedia Export Part ${part} of ${totalParts} (articles ${startIdx + 1}-${startIdx + selected.length} of ${filtered.length})`,
      `Source: ${base}/wiki`,
      `JSON API: ${base}/api/wiki/export`,
      navLine,
      '',
      '='.repeat(72),
      '',
      ...selected.map((p) => formatLlmsArticleBlock(p, base)),
      navLine,
      '',
    ];
    sendPlain(res, 200, sections.join('\n'));
    return;
  }

  // Full unfiltered/filtered single dump
  const sections = [
    `# Kabbupedia — Complete Encyclopedia Export (${filtered.length} articles)`,
    `Source: ${base}/wiki`,
    `Chunked Dumps (<35KB each): ${base}/llms-full-1.txt`,
    `JSON API: ${base}/api/wiki/export`,
    '',
    '='.repeat(72),
    '',
    ...filtered.map((p) => formatLlmsArticleBlock(p, base)),
  ];
  sendPlain(res, 200, sections.join('\n'));
}

// Chunked full-text dumps (e.g. /llms-full-1.txt, /llms-full-2.txt), strictly <35KB each
app.get('/llms-full-:part.txt', async (req: Request, res: Response) => {
  const part = parseInt(req.params.part, 10);
  if (!Number.isFinite(part) || part < 1) {
    sendPlain(res, 404, 'Invalid dump part number.');
    return;
  }
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  renderLlmsFullResponse(req, res, pages, part);
});

// llms-full.txt: Complete text dump or paginated chunk (?part=1)
app.get('/llms-full.txt', async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  renderLlmsFullResponse(req, res, pages);
});

// Raw plain-text / Markdown endpoint for any individual article
app.get('/raw/:id', async (req: Request, res: Response) => {
  await ensurePagesLoaded(req.query.refresh === '1');
  const rawId = req.params.id.replace(/\.(txt|md|html?)$/i, '');
  const page = resolveWithRedirect(rawId);
  if (!page) {
    sendPlain(res, 404, `Article "${rawId}" not found.`);
    return;
  }

  const base = getBaseUrl(req);
  const mdBody = htmlToMarkdown(page.content) || page.plainText;
  const entities = extractEntitiesAndKeywords(page);
  const out = [
    `# ${page.title}`,
    `ID: ${page.id}`,
    `URL: ${base}/wiki/${encodeURIComponent(page.id)}`,
    page.categories.length ? `Categories: ${page.categories.join(', ')}` : '',
    entities.length ? `Entities: ${entities.join(', ')}` : '',
    page.updatedAt ? `Updated: ${new Date(page.updatedAt).toISOString()}` : '',
    '',
    mdBody,
    '',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  res.setHeader('Cache-Control', 'public, max-age=60');
  sendPlain(res, 200, out);
});

function renderSsrShell(opts: {
  title: string;
  description: string;
  canonicalUrl: string;
  jsonLd: Record<string, unknown>;
  bodyHtml: string;
  extraHeadTags?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(opts.title)}</title>
<meta name="description" content="${escapeHtml(opts.description)}">
<meta name="robots" content="index, follow">
<meta property="og:site_name" content="Kabbupedia">
<meta property="og:title" content="${escapeHtml(opts.title)}">
<meta property="og:description" content="${escapeHtml(opts.description)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${escapeHtml(opts.canonicalUrl)}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${escapeHtml(opts.title)}">
<meta name="twitter:description" content="${escapeHtml(opts.description)}">
<link rel="canonical" href="${escapeHtml(opts.canonicalUrl)}">
<link rel="alternate" type="text/plain" title="LLMs Text Index" href="/llms.txt">
<link rel="alternate" type="application/json" title="JSON Export" href="/api/wiki/export">
${opts.extraHeadTags || ''}
<script type="application/ld+json">${JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c')}</script>
<style>
:root{--bg:#f6f6f6;--paper:#ffffff;--border:#a2a9b1;--border-light:#c8ccd1;--text:#202122;--text-light:#54595d;--link:#0645ad;--box:#f8f9fa}
@media (prefers-color-scheme:dark){:root{--bg:#0e1113;--paper:#1b2026;--border:#2f3a44;--border-light:#26313b;--text:#e6e8eb;--text-light:#9aa3ad;--link:#8ab4ff;--box:#212830}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Inter,Arial,sans-serif;line-height:1.65;font-size:16px}
a{color:var(--link);text-decoration:none}
a:hover{text-decoration:underline}
header.ssr-top{background:var(--paper);border-bottom:1px solid var(--border);padding:12px 18px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
.ssr-brand{font-family:Georgia,serif;font-weight:700;font-size:18px;color:var(--text)}
.ssr-nav{display:flex;flex-wrap:wrap;gap:10px;font-size:14px}
.ssr-nav a{padding:4px 10px;border:1px solid var(--border-light);border-radius:8px;background:var(--box)}
main.ssr-wrap{max-width:940px;margin:20px auto;padding:24px;background:var(--paper);border:1px solid var(--border);border-radius:12px}
h1{font-family:Georgia,serif;font-weight:400;font-size:30px;margin:0 0 12px;padding-bottom:8px;border-bottom:1px solid var(--border)}
h2{font-family:Georgia,serif;font-weight:400;font-size:22px;margin:26px 0 10px;padding-bottom:4px;border-bottom:1px solid var(--border-light)}
.infobox{float:right;width:320px;max-width:100%;border:1px solid var(--border);background:var(--box);border-radius:10px;overflow:hidden;font-size:14px;margin:8px 0 18px 18px;border-collapse:separate;border-spacing:0}
.infobox th,.infobox td{padding:8px 10px;border-bottom:1px solid var(--border-light);vertical-align:top;text-align:left}
.infobox th{overflow-wrap:normal;word-break:normal}
.infobox th:not(.h):not(.sec){min-width:110px;width:34%}
.infobox td{overflow-wrap:break-word;word-break:normal}
.infobox tr:last-child>th,.infobox tr:last-child>td{border-bottom:0}
.infobox th.h,.infobox td.sub,.infobox th.sec{background:var(--border-light);text-align:center}
@media(max-width:760px){.infobox{float:none;width:100%;margin:14px 0}main.ssr-wrap{margin:10px;padding:16px}}
@media(max-width:600px){.infobox{display:block}.infobox tbody{display:block;width:100%}.infobox tr{display:flex;flex-wrap:wrap;width:100%;border-bottom:1px solid var(--border-light)}.infobox tr:last-child{border-bottom:0}.infobox th,.infobox td{border-bottom:0}.infobox th.h,.infobox td.sub,.infobox th.sec{flex:0 0 100%;width:100%;min-width:0;text-align:center;padding:8px 12px}.infobox th:not(.h):not(.sec){flex:0 0 100%;width:100%;min-width:0;padding:8px 12px 2px;font-size:12px;color:var(--text-light);font-weight:700}.infobox tr>td:not(.sub){flex:1 1 135px;min-width:0;padding:2px 12px 10px}}
.edtable{border-collapse:collapse;width:100%;margin:12px 0;font-size:14px}
.edtable th,.edtable td{border:1px solid var(--border);padding:8px 10px;text-align:left}
.edtable th{background:var(--box)}
.chip{display:inline-block;padding:3px 10px;border:1px solid var(--border-light);background:var(--box);border-radius:20px;font-size:12px;margin:0 6px 6px 0;color:var(--text-light)}
.entities{font-size:13px;color:var(--text-light);margin:4px 0 8px}
.entities strong{color:var(--text)}
.card{padding:14px 0;border-bottom:1px solid var(--border-light)}
.card:last-child{border-bottom:0}
.meta-row{font-size:13px;color:var(--text-light);margin-bottom:16px;display:flex;flex-wrap:wrap;gap:10px}
footer.ssr-foot{clear:both;margin-top:32px;padding-top:12px;border-top:1px solid var(--border-light);font-size:13px;color:var(--text-light)}
</style>
</head>
<body>
<header class="ssr-top">
<a class="ssr-brand" href="/wiki">📚 Kabbupedia</a>
<nav class="ssr-nav" aria-label="Directory navigation">
<a href="/?app=1">Interactive Wiki</a>
<a href="/wiki">All Articles</a>
<a href="/wiki/categories">All Categories</a>
<a href="/llms.txt">llms.txt</a>
<a href="/llms-full-1.txt">Text Chunks</a>
<a href="/api/wiki/export">JSON API</a>
</nav>
</header>
<main class="ssr-wrap">
${opts.bodyHtml}
</main>
</body>
</html>`;
}

function renderDirectoryHtml(
  req: Request,
  pages: WikiPageData[],
  opts: { categoryOverride?: string; canonicalPath?: string } = {}
): string {
  const base = getBaseUrl(req);
  const catFilter = String(opts.categoryOverride ?? req.query.category ?? '').trim();
  const qFilter = String(req.query.q || '').trim().toLowerCase();

  let filtered = pages;
  if (catFilter) {
    filtered = filtered.filter((p) =>
      p.categories.some((c) => c.toLowerCase() === catFilter.toLowerCase())
    );
  }
  if (qFilter) {
    filtered = filtered.filter(
      (p) =>
        p.title.toLowerCase().includes(qFilter) || p.plainText.toLowerCase().includes(qFilter)
    );
  }

  const hasPageParam = Boolean(req.query.page || req.query.limit);
  const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
  const limitNum = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
  const paged = hasPageParam
    ? filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum)
    : filtered;

  const allCats = Array.from(
    new Set(pages.flatMap((p) => p.categories).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  const chunks = buildLlmsChunks(pages, base);
  const chunkLinks = chunks
    .map(
      (c) =>
        `<a class="chip" href="/llms-full-${c.part}.txt">Part ${c.part} (${(c.byteLength / 1024).toFixed(0)} KB)</a>`
    )
    .join('');

  const catHtml = allCats.length
    ? `<div style="margin:14px 0"><strong>Categories:</strong> <a class="chip" href="/wiki">All (${pages.length})</a><a class="chip" href="/wiki/categories">All Categories Index</a>${allCats
        .map(
          (c) =>
            `<a class="chip" href="/wiki/category/${encodeURIComponent(c)}">${escapeHtml(c)}</a>`
        )
        .join('')}</div>`
    : '';

  const listHtml = paged.length
    ? paged
        .map((p) => {
          const words = p.plainText.split(/\s+/).filter(Boolean).length;
          const opening = extractOpeningSentences(p.content, p.plainText, 320);
          const entities = extractEntitiesAndKeywords(p, 9);
          const cats = p.categories
            .map(
              (c) =>
                `<a class="chip" href="/wiki/category/${encodeURIComponent(c)}">${escapeHtml(c)}</a>`
            )
            .join('');
          return `<article class="card">
<h2 style="margin:0 0 6px;border:0;font-size:20px"><a href="/wiki/${encodeURIComponent(p.id)}">${escapeHtml(p.title)}</a></h2>
<p style="margin:0 0 6px">${escapeHtml(opening || 'No summary available.')}</p>
${entities.length ? `<div class="entities"><strong>Entities &amp; keywords:</strong> ${escapeHtml(entities.join(' · '))}</div>` : ''}
<div style="font-size:13px;color:var(--text-light)">${words} words · <a href="/wiki/${encodeURIComponent(p.id)}">Read HTML</a> · <a href="/raw/${encodeURIComponent(p.id)}">Plain text / Markdown</a> · <a href="/api/wiki/page/${encodeURIComponent(p.id)}">JSON</a> · <a href="/?app=1#/${encodeURIComponent(p.id)}">Interactive view</a></div>
${cats ? `<div style="margin-top:6px">${cats}</div>` : ''}
</article>`;
        })
        .join('\n')
    : '<p><em>No matching articles found.</em></p>';

  const title = catFilter
    ? `Category: ${catFilter} — Kabbupedia`
    : 'Kabbupedia — All Articles Directory';
  const desc = `Browse all ${pages.length} articles of Kabbupedia, the free encyclopedia of the Trips series and the Kabbuist world.`;
  const canonicalPath =
    opts.canonicalPath ||
    (catFilter ? `/wiki/category/${encodeURIComponent(catFilter)}` : '/wiki');
  const canonicalUrl = `${base}${canonicalPath}`;

  return renderSsrShell({
    title,
    description: desc,
    canonicalUrl,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: title,
      description: desc,
      url: canonicalUrl,
      numberOfItems: filtered.length,
    },
    bodyHtml: `<h1>${escapeHtml(catFilter ? `Category: ${catFilter}` : 'Kabbupedia Article Directory')}</h1>
<p>${escapeHtml(desc)} Every article is available directly in clean HTML, Markdown/plain text, and JSON with no JavaScript or login required. <a href="/?app=1">Open Interactive Wiki App</a></p>
<div style="margin:10px 0 14px;font-size:13px;color:var(--text-light)"><strong>Plain-text chunks (&lt;35 KB each):</strong> ${chunkLinks} · <a href="/api/wiki/search?q=kabbu">Search API</a> · <a href="/openapi.json">OpenAPI</a></div>
<form method="get" action="/wiki" style="display:flex;gap:8px;margin:14px 0">
<input type="search" name="q" value="${escapeHtml(req.query.q ? String(req.query.q) : '')}" placeholder="Filter articles…" style="flex:1;padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--paper);color:var(--text);font-size:15px">
<button type="submit" style="padding:8px 14px;border:1px solid var(--border);border-radius:8px;background:var(--box);color:var(--text);cursor:pointer">Search</button>
</form>
${catHtml}
${listHtml}
<footer class="ssr-foot">Machine-readable feeds: <a href="/llms.txt">/llms.txt</a> · <a href="/llms-full-1.txt">/llms-full-1.txt</a> · <a href="/llms-full.txt">/llms-full.txt</a> · <a href="/api/wiki/search?q=">/api/wiki/search</a> · <a href="/api/wiki/export">/api/wiki/export</a> · <a href="/api/wiki/export.ndjson">/api/wiki/export.ndjson</a> · <a href="/sitemap.xml">/sitemap.xml</a> · <a href="/openapi.json">/openapi.json</a></footer>`,
  });
}

function renderCategoriesIndexHtml(req: Request, pages: WikiPageData[]): string {
  const base = getBaseUrl(req);
  const catCounts = new Map<string, string[]>();
  for (const p of pages) {
    for (const c of p.categories) {
      if (!c) continue;
      const list = catCounts.get(c) || [];
      list.push(p.title);
      catCounts.set(c, list);
    }
  }
  const sorted = Array.from(catCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const listHtml = sorted.length
    ? sorted
        .map(
          ([name, members]) =>
            `<article class="card"><h2 style="margin:0 0 6px;border:0;font-size:20px"><a href="/wiki/category/${encodeURIComponent(name)}">${escapeHtml(name)}</a> (${members.length})</h2><p style="margin:0;color:var(--text-light);font-size:14px">${escapeHtml(members.slice(0, 10).join(', '))}${members.length > 10 ? ` … (+${members.length - 10} more)` : ''}</p></article>`
        )
        .join('\n')
    : '<p><em>No categories are currently assigned.</em></p>';

  const canonicalUrl = `${base}/wiki/categories`;
  return renderSsrShell({
    title: 'All Categories — Kabbupedia',
    description: `Browse all ${sorted.length} categories across ${pages.length} articles in Kabbupedia.`,
    canonicalUrl,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'All Categories — Kabbupedia',
      url: canonicalUrl,
      numberOfItems: sorted.length,
    },
    bodyHtml: `<h1>All Categories (${sorted.length})</h1>
<p>Browse Kabbupedia articles grouped by category, or view <a href="/wiki">all ${pages.length} articles alphabetically</a>.</p>
${listHtml}
<footer class="ssr-foot"><a href="/wiki">← All Kabbupedia articles</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/sitemap.xml">/sitemap.xml</a></footer>`,
  });
}

function sendSsrArticleResponse(
  req: Request,
  res: Response,
  rawParam: string,
  canonicalOverride?: string
) {
  const fmt = wantsFormat(req);
  if (/\.(txt|md)$/i.test(rawParam) || fmt === 'markdown' || fmt === 'text') {
    const cleanId = rawParam.replace(/\.(txt|md|html?)$/i, '');
    const page = resolveWithRedirect(cleanId);
    if (!page) {
      sendPlain(res, 404, `Article "${cleanId}" not found.`);
      return;
    }
    const base = getBaseUrl(req);
    const mdBody = htmlToMarkdown(page.content) || page.plainText;
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Vary', 'Accept, User-Agent');
    sendPlain(
      res,
      200,
      `# ${page.title}\nID: ${page.id}\nURL: ${base}/wiki/${encodeURIComponent(page.id)}\nCategories: ${page.categories.join(', ') || 'None'}\n\n${mdBody}\n`
    );
    return;
  }

  if (/\.json$/i.test(rawParam) || fmt === 'json') {
    const cleanId = rawParam.replace(/\.json$/i, '');
    const page = resolveWithRedirect(cleanId);
    if (!page) {
      sendJson(res, 404, { error: `Article "${cleanId}" not found.` });
      return;
    }
    const base = getBaseUrl(req);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Vary', 'Accept, User-Agent');
    sendJson(res, 200, {
      ...page,
      slug: page.id,
      entities: extractEntitiesAndKeywords(page),
      markdown: htmlToMarkdown(page.content) || page.plainText,
      url: `${base}/wiki/${encodeURIComponent(page.id)}`,
      rawUrl: `${base}/raw/${encodeURIComponent(page.id)}`,
    });
    return;
  }

  if (/^special:categories$/i.test(rawParam)) {
    const pages = Array.from(pageStore.values()).sort((a, b) => a.title.localeCompare(b.title));
    sendHtml(res, 200, renderCategoriesIndexHtml(req, pages));
    return;
  }

  if (/^category:/i.test(rawParam)) {
    const catName = rawParam.slice(9).trim();
    const pages = Array.from(pageStore.values()).sort((a, b) => a.title.localeCompare(b.title));
    sendHtml(
      res,
      200,
      renderDirectoryHtml(req, pages, {
        categoryOverride: catName,
        canonicalPath: `/wiki/category/${encodeURIComponent(catName)}`,
      })
    );
    return;
  }

  const page = resolveWithRedirect(rawParam);
  if (!page) {
    const base = getBaseUrl(req);
    const html = renderSsrShell({
      title: `Article not found — Kabbupedia`,
      description: `The requested Kabbupedia article "${rawParam}" was not found.`,
      canonicalUrl: `${base}/wiki/${encodeURIComponent(rawParam)}`,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: 'Article not found',
      },
      bodyHtml: `<h1>Article not found</h1><p>No article matching <strong>${escapeHtml(rawParam)}</strong> exists on Kabbupedia.</p><p><a href="/wiki">Browse all Kabbupedia articles</a></p>`,
    });
    sendHtml(res, 404, html);
    return;
  }

  const base = getBaseUrl(req);
  const canonicalUrl = canonicalOverride || `${base}/wiki/${encodeURIComponent(page.id)}`;
  const snippet = extractOpeningSentences(page.content, page.plainText, 240);
  const entities = extractEntitiesAndKeywords(page);
  const ssrContent = normalizeInfoboxHtml(
    rewriteHashLinksForSsr(page.content || `<p>${escapeHtml(page.plainText)}</p>`)
  );
  const hasTitleHeading = /<h1[\s>]/i.test(ssrContent);
  const catsHtml = page.categories.length
    ? `<div style="margin-top:14px">${page.categories
        .map(
          (c) =>
            `<a class="chip" href="/wiki/category/${encodeURIComponent(c)}">🗂 ${escapeHtml(c)}</a>`
        )
        .join('')}</div>`
    : '';

  const rawPath = `/raw/${encodeURIComponent(page.id)}`;
  const jsonApiPath = `/api/wiki/page/${encodeURIComponent(page.id)}`;
  const extraHeadTags = `<link rel="alternate" type="text/plain" href="${rawPath}">\n<link rel="alternate" type="application/json" href="${jsonApiPath}">`;

  const bodyHtml = `<div class="meta-row">
<span>Article ID: <code>${escapeHtml(page.id)}</code></span>
${page.updatedAt ? `<span>Updated: ${escapeHtml(new Date(page.updatedAt).toUTCString())}</span>` : ''}
<span><a href="${rawPath}">Plain text / Markdown</a></span>
<span><a href="${jsonApiPath}">JSON</a></span>
<span><a href="/?app=1#/${encodeURIComponent(page.id)}">Open in Interactive App</a></span>
</div>
${hasTitleHeading ? '' : `<h1>${escapeHtml(page.title)}</h1>`}
<article>
${ssrContent}
</article>
${entities.length ? `<div class="entities" style="margin-top:14px"><strong>Related entities &amp; keywords:</strong> ${escapeHtml(entities.join(' · '))}</div>` : ''}
${catsHtml}
<footer class="ssr-foot"><a href="/wiki">← All Kabbupedia articles</a> · <a href="/wiki/categories">All Categories</a> · <a href="/llms.txt">/llms.txt</a> · <a href="/llms-full-1.txt">/llms-full-1.txt</a> · <a href="/api/wiki/export">/api/wiki/export</a></footer>`;

  const html = renderSsrShell({
    title: `${page.title} — Kabbupedia`,
    description: snippet || `${page.title} on Kabbupedia, the free encyclopedia.`,
    canonicalUrl,
    extraHeadTags,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: page.title,
      description: snippet,
      keywords: entities.join(', '),
      url: canonicalUrl,
      dateModified: page.updatedAt ? new Date(page.updatedAt).toISOString() : undefined,
      publisher: {
        '@type': 'Organization',
        name: 'Kabbupedia',
      },
    },
    bodyHtml,
  });

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.setHeader('Vary', 'Accept, User-Agent');
  sendHtml(res, 200, html);
}

// Category index & category pages (real crawlable URLs)
app.get('/wiki/categories', async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendHtml(res, 200, renderCategoriesIndexHtml(req, pages));
});

app.get('/wiki/category/:category', async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  const category = String(req.params.category || '').trim();
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendHtml(
    res,
    200,
    renderDirectoryHtml(req, pages, {
      categoryOverride: category,
      canonicalPath: `/wiki/category/${encodeURIComponent(category)}`,
    })
  );
});

// Static HTML directory (zero JS, ideal for crawlers, Python, and AI browsing tools)
app.get(['/wiki', '/main', '/articles', '/page'], async (req: Request, res: Response) => {
  const pages = await ensurePagesLoaded(req.query.refresh === '1');
  const fmt = wantsFormat(req);
  const base = getBaseUrl(req);

  res.setHeader('Cache-Control', 'public, max-age=60');
  res.setHeader('Vary', 'Accept, User-Agent');

  if (fmt === 'json') {
    const out = pages.map((p) => {
      const opening = extractOpeningSentences(p.content, p.plainText, 300);
      return {
        id: p.id,
        slug: p.id,
        title: p.title,
        categories: p.categories,
        entities: extractEntitiesAndKeywords(p, 8),
        snippet: opening,
        url: `${base}/wiki/${encodeURIComponent(p.id)}`,
        rawUrl: `${base}/raw/${encodeURIComponent(p.id)}`,
        apiUrl: `${base}/api/wiki/page/${encodeURIComponent(p.id)}`,
      };
    });
    sendJson(res, 200, { total: out.length, pages: out });
    return;
  }
  if (fmt === 'markdown' || fmt === 'text') {
    sendPlain(res, 200, buildLlmsTxt(pages, base));
    return;
  }

  sendHtml(res, 200, renderDirectoryHtml(req, pages, { canonicalPath: '/wiki' }));
});

// Server-side rendered individual article route (plus .txt / .md / .json / .html extensions)
app.get(
  ['/wiki/:id', '/page/:id', '/article/:id', '/articles/:id'],
  async (req: Request, res: Response) => {
    const rawParam = req.params.id;
    const pages = await ensurePagesLoaded(req.query.refresh === '1');
    if (rawParam.toLowerCase() === 'main') {
      res.setHeader('Cache-Control', 'public, max-age=60');
      sendHtml(res, 200, renderDirectoryHtml(req, pages, { canonicalPath: '/wiki/main' }));
      return;
    }
    sendSsrArticleResponse(req, res, rawParam);
  }
);

// API: List all wiki pages (accessible to browsers, scripts, and crawlers)
app.get('/api/wiki/pages', async (req: Request, res: Response) => {
  const pagesList = await ensurePagesLoaded(req.query.refresh === '1');
  const base = getBaseUrl(req);
  const catFilter = String(req.query.category || '').trim().toLowerCase();
  const qFilter = String(req.query.q || '').trim().toLowerCase();

  let filtered = pagesList;
  if (catFilter) {
    filtered = filtered.filter((p) => p.categories.some((c) => c.toLowerCase() === catFilter));
  }
  if (qFilter) {
    filtered = filtered.filter(
      (p) => p.title.toLowerCase().includes(qFilter) || p.plainText.toLowerCase().includes(qFilter)
    );
  }

  const pageNum = parseInt(String(req.query.page || '0'), 10) || 0;
  const limitNum = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '200'), 10) || 200));
  const slice =
    pageNum > 0 ? filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum) : filtered;

  const pages = slice.map((p) => ({
    id: p.id,
    slug: p.id,
    title: p.title,
    categories: p.categories,
    entities: extractEntitiesAndKeywords(p, 8),
    wordCount: p.plainText.split(/\s+/).filter(Boolean).length,
    snippet: extractOpeningSentences(p.content, p.plainText, 300),
    url: `${base}/wiki/${encodeURIComponent(p.id)}`,
    rawUrl: `${base}/raw/${encodeURIComponent(p.id)}`,
    apiUrl: `${base}/api/wiki/page/${encodeURIComponent(p.id)}`,
    updatedAt: p.updatedAt,
    updatedBy: p.updatedBy,
  }));
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendJson(res, 200, {
    total: filtered.length,
    count: pages.length,
    page: pageNum || 1,
    totalPages: pageNum > 0 ? Math.max(1, Math.ceil(filtered.length / limitNum)) : 1,
    pages,
  });
});

// API: Full or paginated/filtered export of wiki pages (JSON or NDJSON)
async function handleExport(req: Request, res: Response, forceNdjson = false) {
  const pagesList = await ensurePagesLoaded(req.query.refresh === '1');
  const base = getBaseUrl(req);
  const catFilter = String(req.query.category || '').trim().toLowerCase();
  const qFilter = String(req.query.q || '').trim().toLowerCase();
  const idsParam = String(req.query.ids || '').trim();
  const includeParam = String(req.query.include || '').trim().toLowerCase();
  const includeSet = includeParam
    ? new Set(
        includeParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      )
    : null;

  let filtered = pagesList;
  if (idsParam) {
    const wanted = new Set(
      idsParam
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    filtered = filtered.filter((p) => wanted.has(p.id.toLowerCase()));
  }
  if (catFilter) {
    filtered = filtered.filter((p) => p.categories.some((c) => c.toLowerCase() === catFilter));
  }
  if (qFilter) {
    filtered = filtered.filter(
      (p) => p.title.toLowerCase().includes(qFilter) || p.plainText.toLowerCase().includes(qFilter)
    );
  }

  const pageNum = parseInt(String(req.query.page || '0'), 10) || 0;
  const limitNum = Math.min(200, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));
  const selected =
    pageNum > 0 ? filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum) : filtered;

  const articles = selected.map((p) => {
    const entry: Record<string, unknown> = {
      id: p.id,
      slug: p.id,
      title: p.title,
      categories: p.categories,
      entities: extractEntitiesAndKeywords(p),
      url: `${base}/wiki/${encodeURIComponent(p.id)}`,
      rawUrl: `${base}/raw/${encodeURIComponent(p.id)}`,
      updatedAt: p.updatedAt,
      updatedBy: p.updatedBy,
    };
    if (!includeSet || includeSet.has('content') || includeSet.has('html')) {
      entry.content = p.content;
    }
    if (!includeSet || includeSet.has('plaintext') || includeSet.has('text')) {
      entry.plainText = p.plainText;
    }
    if (!includeSet || includeSet.has('markdown') || includeSet.has('md')) {
      entry.markdown = htmlToMarkdown(p.content) || p.plainText;
    }
    return entry;
  });

  res.setHeader('Cache-Control', 'public, max-age=60');
  if (forceNdjson || String(req.query.format || '').toLowerCase() === 'ndjson') {
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.send(articles.map((a) => JSON.stringify(a)).join('\n'));
    return;
  }

  sendJson(res, 200, {
    wiki: 'Kabbupedia',
    total: filtered.length,
    count: articles.length,
    page: pageNum || 1,
    totalPages: pageNum > 0 ? Math.max(1, Math.ceil(filtered.length / limitNum)) : 1,
    exportedAt: new Date().toISOString(),
    articles,
  });
}

app.get('/api/wiki/export', (req: Request, res: Response) => {
  handleExport(req, res, false);
});

app.get(['/api/wiki/export.ndjson', '/api/wiki/export.jsonl'], (req: Request, res: Response) => {
  handleExport(req, res, true);
});

// API: Get specific page details and content
app.get('/api/wiki/page/:id', async (req: Request, res: Response) => {
  await ensurePagesLoaded(req.query.refresh === '1');
  const id = req.params.id;
  const page = resolveWithRedirect(id);
  if (!page) {
    sendJson(res, 404, { error: `Article "${id}" not found.` });
    return;
  }
  const base = getBaseUrl(req);
  res.setHeader('Cache-Control', 'public, max-age=60');
  sendJson(res, 200, {
    ...page,
    slug: page.id,
    entities: extractEntitiesAndKeywords(page),
    markdown: htmlToMarkdown(page.content) || page.plainText,
    url: `${base}/wiki/${encodeURIComponent(page.id)}`,
    rawUrl: `${base}/raw/${encodeURIComponent(page.id)}`,
  });
});

function extractFocusedSnippet(text: string, tokens: string[], maxLen = 280): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (!tokens.length || clean.length <= maxLen) return trimAtWordBoundary(clean, maxLen);

  const low = clean.toLowerCase();
  let bestPos = -1;
  let bestScore = -1;
  for (let i = 0; i < low.length; i += 60) {
    const windowStr = low.slice(i, i + maxLen);
    let score = 0;
    for (const tok of tokens) {
      if (windowStr.includes(tok)) score++;
    }
    if (score > bestScore) {
      bestScore = score;
      bestPos = i;
    }
  }
  if (bestPos <= 0 || bestScore <= 0) {
    return trimAtWordBoundary(clean, maxLen);
  }
  // Snap start to word boundary
  let start = Math.max(0, bestPos - 30);
  if (start > 0) {
    const nextSpace = clean.indexOf(' ', start);
    if (nextSpace > -1 && nextSpace < start + 25) start = nextSpace + 1;
  }
  const slice = trimAtWordBoundary(clean.slice(start), maxLen);
  return (start > 0 ? '…' : '') + slice;
}

async function runWikiSearch(
  queryStr: string,
  base: string,
  opts: { limit?: number; full?: boolean } = {}
) {
  const query = queryStr.trim().toLowerCase();
  const all = await ensurePagesLoaded();
  if (!query) return [];
  const tokens = query.split(/\s+/).filter(Boolean);
  const limit = Math.min(100, Math.max(1, opts.limit || 15));
  return all
    .map((p) => {
      let score = 0;
      const tLow = p.title.toLowerCase();
      const bLow = p.plainText.toLowerCase();
      const catLow = p.categories.join(' ').toLowerCase();
      const entities = extractEntitiesAndKeywords(p);
      const entLow = entities.join(' ').toLowerCase();
      if (tLow === query) score += 100;
      else if (tLow.includes(query)) score += 50;
      if (entLow.includes(query)) score += 30;
      if (bLow.includes(query)) score += 25;
      for (const tok of tokens) {
        if (tLow.includes(tok)) score += 20;
        if (entLow.includes(tok)) score += 15;
        if (catLow.includes(tok)) score += 12;
        if (bLow.includes(tok)) score += 5;
      }
      return { page: p, entities, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => {
      const slug = encodeURIComponent(x.page.id);
      const baseRes: Record<string, unknown> = {
        id: x.page.id,
        slug: x.page.id,
        title: x.page.title,
        categories: x.page.categories,
        entities: x.entities,
        snippet: extractFocusedSnippet(
          extractBodySummary(x.page.content, x.page.plainText),
          tokens,
          280
        ),
        url: `${base}/wiki/${slug}`,
        wikiUrl: `/wiki/${slug}`,
        rawUrl: `${base}/raw/${slug}`,
        rawPath: `/raw/${slug}`,
        apiUrl: `${base}/api/wiki/page/${slug}`,
        score: x.score,
      };
      if (opts.full) {
        baseRes.plainText = x.page.plainText;
        baseRes.markdown = htmlToMarkdown(x.page.content) || x.page.plainText;
      }
      return baseRes;
    });
}

// Public Search API (GET ?q=<query> & POST { query })
app.get('/api/wiki/search', async (req: Request, res: Response) => {
  const q = String(req.query.q || req.query.query || '');
  const limit = parseInt(String(req.query.limit || '15'), 10) || 15;
  const full = req.query.full === '1' || req.query.full === 'true';
  const results = await runWikiSearch(q, getBaseUrl(req), { limit, full });
  res.setHeader('Cache-Control', 'public, max-age=30');
  sendJson(res, 200, { query: q, count: results.length, results });
});

app.post('/api/wiki/search', async (req: Request, res: Response) => {
  const q = String(req.body?.query || req.body?.q || '');
  const limit = parseInt(String(req.body?.limit || req.query.limit || '15'), 10) || 15;
  const full = req.body?.full === true || req.body?.full === '1' || req.query.full === '1';
  const results = await runWikiSearch(q, getBaseUrl(req), { limit, full });
  sendJson(res, 200, { query: q, count: results.length, results });
});

// Hydrate index.html with visible SSR article directory (complete opening sentences, entities/keywords, real URLs, canonical & robots meta, JSON-LD)
function hydrateRootHtml(rawHtml: string, pages: WikiPageData[], base: string): string {
  const articleCards = pages.length
    ? pages
        .map((p) => {
          const opening = extractOpeningSentences(p.content, p.plainText, 280);
          const entities = extractEntitiesAndKeywords(p, 8);
          const cats = p.categories.length
            ? ` · Categories: ${p.categories
                .map(
                  (c) =>
                    `<a href="/wiki/category/${encodeURIComponent(c)}" data-spa-nav="Category:${escapeHtml(c)}">${escapeHtml(c)}</a>`
                )
                .join(', ')}`
            : '';
          return `<article style="padding:10px 12px;border:1px solid var(--border-light);background:var(--paper);border-radius:8px">
<div style="font-weight:700;font-size:15px;margin-bottom:4px"><a href="/wiki/${encodeURIComponent(p.id)}" data-spa-nav="${escapeHtml(p.id)}">${escapeHtml(p.title)}</a> · <a href="/raw/${encodeURIComponent(p.id)}" style="font-weight:400;font-size:12px">Raw text</a></div>
<p style="margin:0 0 4px;font-size:13.5px;line-height:1.45">${escapeHtml(opening || 'No summary available.')}</p>
${entities.length ? `<div style="font-size:12px;color:var(--text-light)"><strong>Entities:</strong> ${escapeHtml(entities.join(' · '))}${cats}</div>` : cats ? `<div style="font-size:12px;color:var(--text-light)">${cats.slice(3)}</div>` : ''}
</article>`;
        })
        .join('')
    : '<em>No articles published yet.</em>';

  let out = rawHtml
    .replace('<span id="artCount">0</span>', `<span id="artCount">${pages.length}</span>`)
    .replace(
      /<(?:div|p) id="mainArticleList"[^>]*><em>Connecting to server…<\/em><\/(?:div|p)>/,
      `<div id="mainArticleList" style="display:grid;grid-template-columns:1fr;gap:8px;margin:10px 0">${articleCards}</div><p style="font-size:13px;color:var(--text-light);margin-top:8px">Open data &amp; no-JS views: <a href="/wiki" data-static="1">Static HTML Directory</a> · <a href="/wiki/categories" data-static="1">All Categories</a> · <a href="/llms.txt">llms.txt</a> · <a href="/llms-full-1.txt">Plain-Text Chunks (&lt;35KB)</a> · <a href="/llms-full.txt">Full Text Dump</a> · <a href="/api/wiki/search?q=">Search API</a> · <a href="/api/wiki/export">JSON API</a> · <a href="/openapi.json">OpenAPI</a></p>`
    );

  // Rewrite any remaining static #/... hrefs in initial HTML (leave JS code inside <script> untouched)
  const scriptStart = out.indexOf('<script>');
  if (scriptStart > -1) {
    out = rewriteHashLinksForSsr(out.slice(0, scriptStart)) + out.slice(scriptStart);
  } else {
    out = rewriteHashLinksForSsr(out);
  }

  const itemListLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: 'Kabbupedia',
    url: `${base}/`,
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: pages.length,
      itemListElement: pages.map((p, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        name: p.title,
        url: `${base}/wiki/${encodeURIComponent(p.id)}`,
        description: extractOpeningSentences(p.content, p.plainText, 240),
      })),
    },
  };

  // Inject self-referencing canonical + og:url + full article catalog JSON-LD in <head>
  const canonicalTags = `<link rel="canonical" href="${escapeHtml(base)}/">\n<meta property="og:url" content="${escapeHtml(base)}/">\n<script type="application/ld+json">${JSON.stringify(itemListLd).replace(/</g, '\\u003c')}</script>`;
  out = out.replace('</head>', `${canonicalTags}\n</head>`);
  return out;
}

// Mount Vite or serve static files with SSR hydration & crawler content negotiation on `/`
async function startServer() {
  let vite: ViteDevServer | null = null;
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });
  }

  app.get(['/', '/index.html'], async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestedPage = String(req.query.page || req.query.p || '').trim();
      const pages = await ensurePagesLoaded();
      const base = getBaseUrl(req);
      if (requestedPage) {
        sendSsrArticleResponse(req, res, requestedPage, `${base}/wiki/${encodeURIComponent(requestedPage)}`);
        return;
      }

      const fmt = wantsFormat(req);
      const forceApp = req.query.app === '1' || req.query.app === 'true';

      res.setHeader('Vary', 'Accept, User-Agent');
      res.setHeader('Cache-Control', 'public, max-age=60');

      if (!forceApp && fmt === 'json') {
        const out = pages.map((p) => ({
          id: p.id,
          slug: p.id,
          title: p.title,
          categories: p.categories,
          entities: extractEntitiesAndKeywords(p, 8),
          snippet: extractOpeningSentences(p.content, p.plainText, 300),
          url: `${base}/wiki/${encodeURIComponent(p.id)}`,
          rawUrl: `${base}/raw/${encodeURIComponent(p.id)}`,
          apiUrl: `${base}/api/wiki/page/${encodeURIComponent(p.id)}`,
        }));
        sendJson(res, 200, {
          wiki: 'Kabbupedia',
          total: out.length,
          endpoints: {
            directory: `${base}/wiki`,
            categories: `${base}/wiki/categories`,
            llmsIndex: `${base}/llms.txt`,
            llmsChunk1: `${base}/llms-full-1.txt`,
            llmsFull: `${base}/llms-full.txt`,
            search: `${base}/api/wiki/search?q=QUERY`,
            exportJson: `${base}/api/wiki/export`,
            exportNdjson: `${base}/api/wiki/export.ndjson`,
            openapi: `${base}/openapi.json`,
          },
          pages: out,
        });
        return;
      }

      if (!forceApp && (fmt === 'markdown' || fmt === 'text')) {
        sendPlain(res, 200, buildLlmsTxt(pages, base));
        return;
      }

      if (!forceApp && (fmt === 'ssr' || isScraperClient(req))) {
        sendHtml(res, 200, renderDirectoryHtml(req, pages, { canonicalPath: '/' }));
        return;
      }

      const htmlPath = isProd
        ? path.resolve(__dirname, 'dist', 'index.html')
        : path.resolve(__dirname, 'index.html');

      let html = fs.readFileSync(htmlPath, 'utf-8');
      html = hydrateRootHtml(html, pages, base);

      if (vite) {
        html = await vite.transformIndexHtml(req.originalUrl, html);
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(html);
    } catch (err) {
      next(err);
    }
  });

  // Direct slug SSR fallback (e.g., GET /freedom-of-panama or GET /Freedom_of_Panama)
  app.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
    const slug = String(req.params.slug || '');
    if (
      !slug ||
      slug.startsWith('@') ||
      slug.startsWith('__') ||
      slug.startsWith('api') ||
      /\.(js|mjs|ts|tsx|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map|xml)$/i.test(slug)
    ) {
      next();
      return;
    }
    try {
      await ensurePagesLoaded();
      const page = resolveWithRedirect(slug);
      if (page) {
        const base = getBaseUrl(req);
        sendSsrArticleResponse(req, res, slug, `${base}/${encodeURIComponent(page.id)}`);
        return;
      }
    } catch {
      // fall through
    }
    next();
  });

  if (isProd) {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', async (req: Request, res: Response) => {
      try {
        const pages = await ensurePagesLoaded();
        const base = getBaseUrl(req);
        const htmlPath = path.resolve(__dirname, 'dist', 'index.html');
        const html = hydrateRootHtml(fs.readFileSync(htmlPath, 'utf-8'), pages, base);
        res.status(200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
      } catch {
        res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
      }
    });
  } else if (vite) {
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Kabbupedia Server running at http://localhost:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Server startup failed:', err);
});
