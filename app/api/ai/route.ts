// app/api/ai/route.ts — the ONLY place the site talks to an AI model (Groq free tier by default).
//
// Token-saving design:
//  1. One AI call per search ("lookup" classifies the query AND returns the data).
//  2. GET requests with Cache-Control: s-maxage, so Vercel's CDN serves repeat
//     searches (from any visitor) without calling the AI again.
//  3. A small in-memory cache per serverless instance as a second layer.
//  4. Hard caps: short queries only, small max_tokens, best-effort rate limiting.
//
// The free models only know the world up to ~2024, so every lookup is grounded in
// the CURRENT Wikipedia article (free, no key): identify -> fetch Wikipedia -> extract.
//
// Tasks:
//   /api/ai?task=lookup&q=messi&mode=player&lang=en
//   /api/ai?task=squad&team=Real%20Madrid&type=club&lang=en

import { NextRequest, NextResponse } from 'next/server';
import { llmJSON } from '@/lib/llm';
import { wikiFacts, wikiSquad, lookupFromWiki, honoursToTitles, titleToSpanish, wikiIntroEs } from '@/lib/wiki';

export const runtime = 'nodejs';
// Room for 2 AI calls + Wikipedia + one rate-limit wait (Vercel Hobby allows up to 60 s)
export const maxDuration = 45;

const CDN_CACHE = 'public, s-maxage=86400, stale-while-revalidate=604800'; // 1 day fresh, 7 days stale
const MEMORY_TTL = 24 * 60 * 60 * 1000;
const MEMORY_MAX = 500;
const PROMPT_VERSION = 'v10'; // bump to invalidate cached answers after prompt changes
const RATE_LIMIT_PER_MIN = 10; // uncached AI calls per IP per minute (per instance)

const memory = new Map<string, { data: unknown; ts: number }>();
const hits = new Map<string, number[]>();

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function langName(lang: string) {
  return lang === 'es' ? 'Spanish' : 'English';
}

function clean(s: string | null, max = 80): string {
  return (s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > RATE_LIMIT_PER_MIN;
}

function remember(key: string, data: unknown) {
  if (memory.size >= MEMORY_MAX) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  memory.set(key, { data, ts: Date.now() });
}

// ---------------------------------------------------------------------------
// Schemas (kept compact: every property costs input tokens on every call)
// ---------------------------------------------------------------------------

const str = { type: 'string' };
const num = { type: 'integer', description: 'Omit if unknown' };
const strList = { type: 'array', items: str };

const LOOKUP_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['player', 'club', 'national', 'unknown'] },
    name: { ...str, description: 'Corrected official name' },
    country: str,
    confidence: { type: 'integer', description: '0-100' },
    player: {
      type: 'object',
      description: 'Only when kind=player',
      properties: {
        position: str,
        preferredPosition: str,
        preferredFoot: { type: 'string', enum: ['Left', 'Right', 'Both', 'Unknown'] },
        currentTeam: str,
        birthDate: { ...str, description: 'YYYY-MM-DD' },
        nationality: str,
        careerGoals: { type: 'integer', description: 'Sum of senior club league goals in the infobox; omit if unknown' },
        careerAssists: num,
        internationalAppearances: { type: 'integer', description: 'Senior national team caps; omit if unknown' },
        internationalGoals: { type: 'integer', description: 'Senior national team goals; omit if unknown' },
        majorAchievements: { ...strList, description: 'Senior trophies actually won, each as "Competition (years)", e.g. "Copa América (2021, 2024)"; never runner-up places' },
        careerSummary: { ...str, description: '2-3 sentences' },
        careerTimeline: {
          type: 'array',
          description: 'Senior clubs in order (skip youth and reserve teams)',
          items: { type: 'object', properties: { team: str, years: str }, required: ['team', 'years'] },
        },
        latestTransfer: {
          type: 'object',
          description: 'Move to the CURRENT club. fee only if the facts state it, else "Undisclosed"',
          properties: { fromTeam: str, toTeam: str, date: str, fee: str },
        },
      },
      required: ['position', 'currentTeam', 'nationality', 'careerSummary'],
    },
    team: {
      type: 'object',
      description: 'Only when kind=club or national',
      properties: {
        coach: str,
        stadium: str,
        foundedYear: num,
        summary: { ...str, description: '2-3 sentences' },
        worldCup: { ...strList, description: 'National teams only: one year per World Cup won, e.g. ["2010", "2026"]' },
        continental: { ...strList, description: 'Every continental title, e.g. "UEFA European Championship (1964, 2008, 2012, 2024)", "Copa América (16)", "UEFA Champions League (15)"' },
        domestic: { ...strList, description: 'e.g. "La Liga (36)", "Copa del Rey (20)"' },
        international: { ...strList, description: 'Clubs: worldwide titles e.g. "FIFA Club World Cup (5)". National teams: other global titles (Confederations Cup, Finalissima) but NOT the World Cup, which goes in worldCup' },
      },
      required: ['coach', 'summary'],
    },
  },
  required: ['kind', 'name', 'confidence'],
};

const IDENTIFY_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['player', 'club', 'national', 'unknown'] },
    wikipediaTitle: { ...str, description: 'Exact English Wikipedia article title, e.g. "FC Barcelona", "Spain national football team", "Vinícius Júnior"' },
    country: str,
  },
  required: ['kind', 'wikipediaTitle'],
};

const BASE_RULES = (lang: string) =>
  `You are a precise football (soccer) database. Today is ${today()}. ` +
  `Use your most recent knowledge; if something may have changed after your training data, omit the field or use "Unknown" rather than guess. ` +
  `Never invent statistics: omit a number when unsure. ` +
  (lang === 'es'
    ? `LANGUAGE: write EVERY text value in Spanish (Spain): summaries, position ("Centrocampista", "Delantero", "Defensa", "Portero", "Extremo"), ` +
      `nationality ("Española", "Argentina", "Francesa"), and trophy/competition names in their usual Spanish form ` +
      `("Copa Mundial de la FIFA (2010, 2026)", "Eurocopa (2024)", "Liga de Campeones de la UEFA (15)", "Copa América (2021, 2024)", "Copa del Rey (20)"). ` +
      `Keep names of people and clubs unchanged.`
    : `Write all text values in English; keep proper names in their usual form.`);

// ---------------------------------------------------------------------------

export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const task = p.get('task');
  const lang = p.get('lang') === 'es' ? 'es' : 'en';

  let key = '';
  let run: () => Promise<{ data: unknown; error?: string }>;

  if (task === 'lookup') {
    const q = clean(p.get('q')).toLowerCase();
    const mode = p.get('mode') === 'team' ? 'team' : p.get('mode') === 'player' ? 'player' : 'auto';
    if (q.length < 2) return NextResponse.json({ error: 'Query too short' }, { status: 400 });
    key = `${PROMPT_VERSION}|lookup|${q}|${mode}|${lang}`;
    run = async () => {
      // 1. Identify the entity (small call on the smaller model, which has its own quota)
      const id = await llmJSON<{ kind: string; wikipediaTitle: string; country?: string }>({
        system:
          'You map football (soccer) search queries to English Wikipedia article titles. Fix typos and nicknames ' +
          '("barca" = FC Barcelona, "vini" = Vinícius Júnior, "spain" = Spain national football team). ' +
          'For ambiguous names choose the most famous. Non-football queries: kind "unknown".',
        user: `Query: "${q}"` + (mode !== 'auto' ? ` (the user is searching for a ${mode})` : ''),
        toolName: 'identify',
        toolDescription: 'Identify the football entity.',
        schema: IDENTIFY_SCHEMA,
        maxTokens: 400,
        models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
      });
      if (!id.data) return { data: null, error: id.error };
      if (id.data.kind === 'unknown') {
        return { data: { kind: 'unknown', name: q, confidence: 0 } };
      }

      // 2. Current facts from Wikipedia
      const hint = id.data.kind === 'player' ? 'footballer' : 'football';
      const facts = await wikiFacts(id.data.wikipediaTitle, `${id.data.wikipediaTitle} ${hint}`);

      // 3. Extract structured data, grounded in those facts
      const res = await llmJSON<any>({
        system:
          BASE_RULES(lang) +
          (facts
            ? ` CURRENT FACTS FROM WIKIPEDIA are given below. They are up to date and OVERRIDE your own memory ` +
              `(your training data is old): current club, coach, titles and years must come from them. ` +
              `Infobox lines like "years5: 2024– / clubs5: Real Madrid" give the career; "World cup best: Champions (2010, 2026)" gives title years. ` +
              `TITLES: take every trophy ONLY from the HONOURS SECTION when it is present; include ALL of its titles ` +
              `(continental ones too, e.g. Copa América, European Championship) and copy their years exactly, as "Competition (years)"; ` +
              `never list runner-up, third place or individual nominations as titles, and never add titles that are not in it. ` +
              `preferredFoot: "Unknown" unless the facts state it. If the facts do not mention something, omit it.`
            : ` No reference facts were found: only state things you are sure are still true, omit the rest.`) +
          ` Fill "player" only for players and "team" only for clubs/national teams.`,
        user:
          `Entity: ${id.data.wikipediaTitle} (${id.data.kind})` +
          (facts ? `\n\n--- WIKIPEDIA (${facts.title}) ---\n${facts.text}` : ''),
        toolName: 'football_entity',
        toolDescription: 'Return the football entity and its key data.',
        schema: LOOKUP_SCHEMA,
        maxTokens: 2000,
      });
      if (!res.data) {
        // AI failed (free limit, cut-off or invalid answer): build the result from Wikipedia alone
        if (facts) {
          const introEs = lang === 'es' ? await wikiIntroEs(facts.title) : undefined;
          return {
            data: { ...lookupFromWiki(facts, id.data.kind, id.data.country, lang, introEs), _grounded: true, _wikiTitle: facts.title, _fallback: true },
          };
        }
        return res;
      }
      // Safety check for national teams/clubs: the AI sometimes drops titles (e.g. Argentina's
      // Copa Américas in Spanish). If Wikipedia's Honours list has more, use that list instead.
      const team = res.data.team;
      if (team && facts?.honours) {
        const wikiTitles = honoursToTitles(facts.honours).filter((t) => !/^FIFA World Cup\b/i.test(t));
        const aiCount = [team.continental, team.domestic, team.international]
          .reduce((n: number, l: any) => n + (Array.isArray(l) ? l.length : 0), 0);
        if (wikiTitles.length > aiCount) {
          team.continental = [];
          team.domestic = [];
          team.international = lang === 'es' ? wikiTitles.map(titleToSpanish) : wikiTitles;
        }
      }
      return {
        data: { ...res.data, kind: res.data.kind || id.data.kind, _grounded: !!facts, _wikiTitle: facts?.title },
      };
    };
  } else if (task === 'squad') {
    const team = clean(p.get('team'));
    const type = p.get('type') === 'national' ? 'national team' : 'club';
    if (team.length < 2) return NextResponse.json({ error: 'Team required' }, { status: 400 });
    key = `${PROMPT_VERSION}|squad|${team.toLowerCase()}|${type}|${lang}`;
    run = async () => {
      // Squad tables on Wikipedia are current and need no AI at all
      const wikiPlayers = await wikiSquad(team);
      // No AI fallback: the free models invent squads (retired or non-existent players).
      // Better to show no squad than a wrong one.
      return { data: { players: wikiPlayers.length >= 11 ? wikiPlayers : [], source: 'Wikipedia' } };
    };
  } else {
    return NextResponse.json({ error: 'Unknown task' }, { status: 400 });
  }

  // Layer 2: per-instance memory cache
  const cached = memory.get(key);
  if (cached && Date.now() - cached.ts < MEMORY_TTL) {
    return NextResponse.json({ data: cached.data, cached: true }, { headers: { 'Cache-Control': CDN_CACHE } });
  }

  const ip = (req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
  if (rateLimited(ip)) {
    return NextResponse.json({ error: 'Too many searches, please wait a minute.' }, { status: 429 });
  }

  const result = await run();
  if (!result.data) {
    // Do not let the CDN cache failures (e.g. free quota used up)
    return NextResponse.json(
      { error: result.error || 'No result' },
      { status: 502, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  remember(key, result.data);
  return NextResponse.json({ data: result.data }, { headers: { 'Cache-Control': CDN_CACHE } });
}
