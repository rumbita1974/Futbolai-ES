// lib/wiki.ts — SERVER-SIDE ONLY. Free, current facts from English Wikipedia (no key needed).
// Used to ground the AI (whose own knowledge is ~2 years old) and to read squads directly.

const API = 'https://en.wikipedia.org/w/api.php?format=json&formatversion=2&redirects=1&origin=*';
// Wikimedia asks API clients to identify themselves
const HEADERS = { 'User-Agent': 'FutbolAI/1.0 (https://www.futbolai.org)' };

async function wiki(params: string): Promise<any | null> {
  try {
    const res = await fetch(`${API}&${params}`, { headers: HEADERS, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// --- wikitext cleaning -------------------------------------------------------

function templateToText(inner: string): string {
  const parts = inner.split('|').map((p) => p.trim());
  const name = (parts[0] || '').toLowerCase();
  if (/birth date|start date|death date/.test(name)) {
    const nums = parts.slice(1).filter((p) => /^\d+$/.test(p));
    return nums.slice(0, 3).join('-');
  }
  if (/^(nowrap|small|nobold|lang|flagicon)/.test(name)) {
    const plain = parts.slice(1).filter((p) => !p.includes('='));
    return plain[plain.length - 1] || '';
  }
  return ''; // other templates (updaters, citations, ...) carry no useful text here
}

export function cleanWikitext(v: string): string {
  let s = v
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref[^>]*\/>/gi, '')
    .replace(/<ref[\s\S]*?<\/ref>/gi, '')
    .replace(/<br\s*\/?>/gi, ', ');
  // resolve templates from the inside out
  for (let i = 0; i < 6 && /\{\{/.test(s); i++) {
    s = s.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => templateToText(inner));
  }
  s = s
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1') // [[target|label]] -> label
    .replace(/'''?/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s;
}

// Split on '|' that are not inside nested {{templates}} or [[links]]
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const two = text.slice(i, i + 2);
    if (two === '{{' || two === '[[') { depth++; cur += two; i++; continue; }
    if ((two === '}}' || two === ']]') && depth > 0) { depth--; cur += two; i++; continue; }
    if (text[i] === '|' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += text[i];
  }
  parts.push(cur);
  return parts;
}

// Pull "key = value" pairs out of the first {{Infobox ...}} block
function infobox(wikitext: string): Array<[string, string]> {
  const start = wikitext.search(/\{\{\s*Infobox/i);
  if (start < 0) return [];
  let depth = 0;
  let end = start;
  for (let i = start; i < wikitext.length - 1; i++) {
    if (wikitext[i] === '{' && wikitext[i + 1] === '{') { depth++; i++; }
    else if (wikitext[i] === '}' && wikitext[i + 1] === '}') { depth--; i++; if (depth === 0) { end = i; break; } }
  }
  const block = wikitext.slice(start + 2, end - 1);
  const skip = /image|caption|logo|badge|kit|pattern|leftarm|rightarm|body|shorts|socks|alt|upright|website|signature|module|medaltemplates|pixels|size|map|fullname|name_?local|nickname|other_?names|abbr|height|update|youth|^elo/i;
  const out: Array<[string, string]> = [];
  for (const line of splitTopLevel(block).slice(1)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || skip.test(key)) continue;
    const val = cleanWikitext(line.slice(eq + 1)).slice(0, 220);
    if (val) out.push([key, val]);
  }
  return out;
}

// --- page lookup -------------------------------------------------------------

async function resolveTitle(title: string, fallbackSearch: string): Promise<string | null> {
  const page = await wiki(`action=query&prop=pageprops&titles=${encodeURIComponent(title)}`);
  const p = page?.query?.pages?.[0];
  if (p && !p.missing && !p.pageprops?.disambiguation) return p.title;

  const search = await wiki(`action=query&list=search&srlimit=5&srprop=&srsearch=${encodeURIComponent(fallbackSearch)}`);
  const hit = (search?.query?.search || []).find(
    (h: any) => !/^(List of|Football in|History of)|women's|\bU-?\d\d\b|disambiguation/i.test(h.title)
  );
  return hit?.title || null;
}

// Plain-text "Honours" section: the authoritative, current list of titles won.
async function wikiHonours(title: string): Promise<string> {
  const sections = await wiki(`action=parse&prop=sections&page=${encodeURIComponent(title)}`);
  const sec = (sections?.parse?.sections || []).find((x: any) =>
    /^honou?rs$/i.test(String(x.line).replace(/<[^>]+>/g, '').trim())
  );
  if (!sec) return '';
  const page = await wiki(`action=parse&prop=wikitext&section=${sec.index}&page=${encodeURIComponent(title)}`);
  let w: string = page?.parse?.wikitext || '';
  // flatten wikitables: drop attributes and markup, keep cell text
  w = w
    .replace(/^\s*\{\|.*$/gm, '')
    .replace(/^\s*\|\}.*$/gm, '')
    .replace(/^\s*\|-.*$/gm, '')
    .replace(/^\s*\|\+.*$/gm, '')
    .replace(/(?:style|class|scope|rowspan|colspan|align|width)\s*=\s*"[^"]*"\s*;?\s*\|?/gi, '')
    .replace(/\[\[(?:File|Image):[^\]]*\]\]/gi, '')
    .replace(/^thumb\|.*$/gim, '');
  const text = cleanWikitext(w.replace(/\n/g, ' ⏎ '))
    .replace(/\s*⏎\s*/g, '\n')
    .replace(/^[!|]\s*/gm, '')
    .replace(/\s*(\|\||!!)\s*/g, ' | ')
    .replace(/\n{2,}/g, '\n')
    .replace(/^=+\s*Honou?rs\s*=+\n?/i, '')
    .replace(/^[\]\[|\s]+$/gm, '') // leftovers of image captions
    .replace(/\n{2,}/g, '\n')
    .trim();
  // Individual awards, friendly/minor trophies and summary tables are not major titles: drop them
  const cut = text.search(/^(=+\s*)?(Individual|Awards|Orders|Records|Friendly|Friendlies|Minor|Other|Chronology|Summary|Youth|Women)\b/im);
  const titles = cut > 0 ? text.slice(0, cut) : text;
  // Shorten very long season lists (clubs with 30+ league titles) but keep the count
  const compact = titles
    .split('\n')
    .map((line) => {
      const items = line.split(/,\s*/);
      if (items.length <= 8) return line;
      return `${items.slice(0, 2).join(', ')}, … , ${items.slice(-3).join(', ')} [total: ${items.length}]`;
    })
    .join('\n');
  return compact.slice(0, 2600);
}

export interface WikiFacts {
  title: string;
  text: string; // compact fact sheet for the AI prompt
  hasHonours: boolean;
  // raw parts, used to build a result without AI if the AI call fails
  fields: Array<[string, string]>;
  intro: string;
  honours: string;
}

/** Current facts (infobox + intro) for a player/club/national team. */
export async function wikiFacts(title: string, searchHint: string): Promise<WikiFacts | null> {
  const resolved = await resolveTitle(title, searchHint);
  if (!resolved) return null;

  const [lead, intro, honours] = await Promise.all([
    wiki(`action=parse&prop=wikitext&section=0&page=${encodeURIComponent(resolved)}`),
    wiki(`action=query&prop=extracts&exintro=1&explaintext=1&exchars=1200&titles=${encodeURIComponent(resolved)}`),
    wikiHonours(resolved),
  ]);

  const fields = infobox(lead?.parse?.wikitext || '');
  const introText: string = intro?.query?.pages?.[0]?.extract || '';
  if (!fields.length && !introText) return null;

  let text = `Wikipedia article: ${resolved}\n`;
  for (const [k, v] of fields) {
    if (text.length > 2200) break;
    text += `${k}: ${v}\n`;
  }
  text += `\nIntro: ${introText.replace(/\s+/g, ' ').slice(0, 1000)}`;
  if (honours) text += `\n\nHONOURS SECTION (complete list of titles):\n${honours}`;
  return { title: resolved, text, hasHonours: !!honours, fields, intro: introText.replace(/\s+/g, ' ').trim(), honours };
}

export interface WikiSquadPlayer {
  name: string;
  position: string;
  nationality?: string;
  age?: number;
}

const POS: Record<string, string> = { GK: 'Goalkeeper', DF: 'Defender', MF: 'Midfielder', FW: 'Forward' };

/** Current squad read directly from the article's squad table (no AI, no tokens). */
export async function wikiSquad(title: string): Promise<WikiSquadPlayer[]> {
  const sections = await wiki(`action=parse&prop=sections&page=${encodeURIComponent(title)}`);
  const list: any[] = sections?.parse?.sections || [];
  const strip = (s: string) => s.replace(/<[^>]+>/g, '').trim();
  const sec =
    list.find((s) => /current squad|first[- ]team squad/i.test(strip(s.line))) ||
    list.find((s) => /^(players|squad)$/i.test(strip(s.line)));
  if (!sec) return [];

  const page = await wiki(`action=parse&prop=wikitext&section=${sec.index}&page=${encodeURIComponent(title)}`);
  const wt: string = page?.parse?.wikitext || '';
  const players: WikiSquadPlayer[] = [];
  const seen = new Set<string>();
  const re = /\{\{\s*(?:nat fs g player|nat fs player|fs player|football squad player)\s*\|([^\n]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wt)) && players.length < 30) {
    const params = m[1];
    // resolve [[target|label]] first so the '|' inside links doesn't split parameters
    const flat = params.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1');
    const get = (k: string) => {
      const r = new RegExp(`(?:^|\\|)\\s*${k}\\s*=\\s*([^|}]*)`, 'i').exec(flat);
      return r ? cleanWikitext(r[1]) : '';
    };
    const name = get('name');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const birth = /birth date and age\|(?:df=y\|)?(\d{4})\|(\d{1,2})\|(\d{1,2})/i.exec(params);
    let age: number | undefined;
    if (birth) {
      const b = new Date(+birth[1], +birth[2] - 1, +birth[3]);
      age = Math.floor((Date.now() - b.getTime()) / (365.25 * 86400000));
    }
    const pos = get('pos').toUpperCase();
    players.push({ name, position: POS[pos] || pos || 'Unknown', nationality: get('nat') || undefined, age });
  }
  return players;
}


// ---------------------------------------------------------------------------
// No-AI fallback: turn Wikipedia facts directly into the lookup result shape.
// Used when the free AI is unavailable or returns something unusable.

function field(f: WikiFacts, re: RegExp): string | undefined {
  const hit = f.fields.find(([k]) => re.test(k));
  return hit?.[1];
}

const tidyYears = (y: string) => y.replace(/\(record\)/gi, '').replace(/\s+\)/g, ')').replace(/\s{2,}/g, ' ').trim();

/** "* La Liga: 2022–23, 2024–25; runner-up: 2023" and "* FIFA World Cup / ** Champions (3): 1978, ..." -> ["La Liga (2022–23, 2024–25)", "FIFA World Cup (1978, ...)"] */
export function honoursToTitles(honours: string): string[] {
  const out: string[] = [];
  let lastComp = '';
  for (const raw of honours.split('\n')) {
    const line = raw.trim();
    const sub = /^\*\*\s*(?:Champions|Winners?)\s*(?:\(\d+\))?\s*:\s*(.+)$/i.exec(line);
    if (sub && lastComp) { out.push(`${lastComp} (${tidyYears(sub[1])})`); continue; }
    const item = /^\*\s*([^:*]+?)\s*:\s*(.+)$/.exec(line);
    if (item) {
      if (/runner|third|fourth|finalist|nominee|top scorer|player of|team of|award|best/i.test(item[1])) continue;
      const years = tidyYears(item[2].split(';')[0]);
      if (/^\d/.test(years)) out.push(`${item[1].replace(/\s*\(\d+\)\s*$/, '').trim()} (${years})`);
      continue;
    }
    const head = /^\*\s*([^:*]+)$/.exec(line);
    if (head) lastComp = head[1].replace(/\s*\(\d+\)\s*$/, '').trim();
  }
  return out.slice(0, 25);
}

export function lookupFromWiki(f: WikiFacts, kind: string, country?: string, lang = 'en', introEs?: string): any {
  const raw = honoursToTitles(f.honours);
  const titles = lang === 'es' ? raw.map(titleToSpanish) : raw;
  const intro = lang === 'es' && introEs ? introEs : f.intro;
  const summary = intro.split(/(?<=\.)\s+/).slice(0, 3).join(' ');
  if (kind === 'player') {
    const timeline: Array<{ team: string; years: string }> = [];
    for (let i = 1; i <= 15; i++) {
      const team = field(f, new RegExp(`^clubs${i}$`, 'i'));
      const years = field(f, new RegExp(`^years${i}$`, 'i'));
      if (team && years && !/(\bII\b|\bB$|reserves|youth|U-?\d\d)/i.test(team)) timeline.push({ team: team.replace(/^→\s*/, ''), years });
    }
    const birth = field(f, /^birth_date$/i);
    return {
      kind: 'player', name: field(f, /^name$/i) || f.title, country, confidence: 70,
      player: {
        position: field(f, /^position$/i) || 'Unknown',
        currentTeam: field(f, /^current_?club$/i) || 'Unknown',
        nationality: country || '',
        birthDate: birth && /^\d{4}-\d{1,2}-\d{1,2}$/.test(birth) ? birth : undefined,
        careerSummary: summary,
        majorAchievements: titles,
        careerTimeline: timeline,
      },
    };
  }
  const wc = titles.find((t) => /^(FIFA World Cup|Copa Mundial de la FIFA)\b/i.test(t));
  return {
    kind, name: field(f, /^name$/i) || f.title, country, confidence: 70,
    team: {
      coach: field(f, /^(coach|manager|head_?coach)$/i) || 'Information not available',
      stadium: field(f, /^(ground|home stadium|stadium)$/i),
      summary,
      worldCup: wc ? (wc.match(/\d{4}/g) || []) : [],
      international: titles.filter((t) => t !== wc),
    },
  };
}

const TITLE_ES: Array<[RegExp, string]> = [
  [/^FIFA World Cup$/i, 'Copa Mundial de la FIFA'],
  [/^FIFA Confederations Cup$/i, 'Copa Confederaciones de la FIFA'],
  [/^(UEFA European Championship|European Championship)$/i, 'Eurocopa'],
  [/Copa Am[eé]rica$/i, 'Copa América'],
  [/^UEFA Nations League$/i, 'Liga de Naciones de la UEFA'],
  [/Finalissima$/i, 'Finalissima'],
  [/^Olympic Games$/i, 'Juegos Olímpicos'],
  [/^Africa Cup of Nations$/i, 'Copa Africana de Naciones'],
  [/^(CONCACAF Gold Cup|Gold Cup)$/i, 'Copa Oro de la CONCACAF'],
  [/^AFC Asian Cup$/i, 'Copa Asiática'],
];

/** Title names in Spanish where we know the usual Spanish form; years untouched. */
export function titleToSpanish(t: string): string {
  const m = /^(.*?)\s*(\(.*\))$/.exec(t);
  const name = (m ? m[1] : t).trim();
  const rest = m ? ' ' + m[2] : '';
  const hit = TITLE_ES.find(([re]) => re.test(name));
  return (hit ? hit[1] : name) + rest;
}

/** Intro of the Spanish Wikipedia article linked to an English one (for the Spanish site). */
export async function wikiIntroEs(enTitle: string): Promise<string> {
  const ll = await wiki(`action=query&prop=langlinks&lllang=es&titles=${encodeURIComponent(enTitle)}`);
  const esTitle = ll?.query?.pages?.[0]?.langlinks?.[0]?.title;
  if (!esTitle) return '';
  try {
    const res = await fetch(
      `https://es.wikipedia.org/w/api.php?format=json&formatversion=2&redirects=1&origin=*&action=query&prop=extracts&exintro=1&explaintext=1&exchars=1200&titles=${encodeURIComponent(esTitle)}`,
      { headers: HEADERS, signal: AbortSignal.timeout(8000) }
    );
    const j = await res.json();
    return String(j?.query?.pages?.[0]?.extract || '').replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}
