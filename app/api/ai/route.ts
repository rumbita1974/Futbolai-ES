// app/api/ai/route.ts — the ONLY place the site talks to an AI model (Groq free tier by default).
//
// Token-saving design:
//  1. One AI call per search ("lookup" classifies the query AND returns the data).
//  2. GET requests with Cache-Control: s-maxage, so Vercel's CDN serves repeat
//     searches (from any visitor) without calling the AI again.
//  3. A small in-memory cache per serverless instance as a second layer.
//  4. Hard caps: short queries only, small max_tokens, best-effort rate limiting.
//
// Tasks:
//   /api/ai?task=lookup&q=messi&mode=player&lang=en
//   /api/ai?task=squad&team=Real%20Madrid&type=club&lang=en
//   /api/ai?task=fact&lang=en&day=2026-12-08

import { NextRequest, NextResponse } from 'next/server';
import { llmJSON } from '@/lib/llm';

export const runtime = 'nodejs';

const CDN_CACHE = 'public, s-maxage=86400, stale-while-revalidate=604800'; // 1 day fresh, 7 days stale
const MEMORY_TTL = 24 * 60 * 60 * 1000;
const MEMORY_MAX = 500;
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
        careerGoals: num,
        careerAssists: num,
        internationalAppearances: num,
        internationalGoals: num,
        majorAchievements: strList,
        careerSummary: { ...str, description: '2-3 sentences' },
        careerTimeline: {
          type: 'array',
          items: { type: 'object', properties: { team: str, years: str }, required: ['team', 'years'] },
        },
        latestTransfer: {
          type: 'object',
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
        worldCup: { ...strList, description: 'World Cup titles with years (national teams)' },
        continental: strList,
        domestic: strList,
        international: strList,
      },
      required: ['coach', 'summary'],
    },
  },
  required: ['kind', 'name', 'confidence'],
};

const SQUAD_SCHEMA = {
  type: 'object',
  properties: {
    players: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: str, position: str, nationality: str, age: num },
        required: ['name', 'position'],
      },
    },
  },
  required: ['players'],
};

const FACT_SCHEMA = {
  type: 'object',
  properties: {
    fact: { ...str, description: 'Under 200 characters, plain text' },
    category: { type: 'string', enum: ['history', 'records', 'players', 'competitions', 'stadia', 'tactics'] },
  },
  required: ['fact', 'category'],
};

const BASE_RULES = (lang: string) =>
  `You are a precise football (soccer) database. Today is ${today()}. ` +
  `Use your most recent knowledge; if something may have changed after your training data, omit the field or use "Unknown" rather than guess. ` +
  `Never invent statistics: omit a number when unsure. Write free-text fields in ${langName(lang)}; keep proper names in their usual form.`;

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
    key = `lookup|${q}|${mode}|${lang}`;
    run = () =>
      llmJSON({
        system:
          BASE_RULES(lang) +
          ` Identify the football player, club or national team the user means, fixing typos and nicknames ` +
          `(e.g. "barca" = FC Barcelona, "vini" = Vinícius Júnior). For ambiguous names choose the most famous. ` +
          `Fill "player" only for players and "team" only for clubs/national teams. ` +
          `If it is not football-related, return kind "unknown".`,
        user: `Query: "${q}"` + (mode !== 'auto' ? ` (the user is searching for a ${mode})` : ''),
        toolName: 'football_entity',
        toolDescription: 'Return the identified football entity and its key data.',
        schema: LOOKUP_SCHEMA,
        maxTokens: 1500,
      });
  } else if (task === 'squad') {
    const team = clean(p.get('team'));
    const type = p.get('type') === 'national' ? 'national team' : 'club';
    if (team.length < 2) return NextResponse.json({ error: 'Team required' }, { status: 400 });
    key = `squad|${team.toLowerCase()}|${type}|${lang}`;
    run = () =>
      llmJSON({
        system: BASE_RULES(lang) + ' Return only real players. Omit anyone you are unsure about.',
        user: `Current squad of ${team} (${type}): up to 23 players.`,
        toolName: 'squad',
        toolDescription: 'Return the current squad.',
        schema: SQUAD_SCHEMA,
        maxTokens: 2000,
      });
  } else if (task === 'fact') {
    const day = clean(p.get('day'), 10) || today();
    key = `fact|${day}|${lang}`;
    run = () =>
      llmJSON({
        system: BASE_RULES(lang),
        user: `Give one interesting, true football fact for ${day}. Vary the topic.`,
        toolName: 'fun_fact',
        toolDescription: 'Return a football fun fact.',
        schema: FACT_SCHEMA,
        maxTokens: 500,
      });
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
