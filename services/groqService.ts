// services/groqService.ts — AI search via the server route /api/ai (Groq free tier).
// The Groq key now lives only on the server (GROQ_API_KEY), never in the browser.
// Nothing secret is shipped to the browser any more.

// Types
export interface Player {
  id?: string;
  name: string;
  currentTeam: string;
  position: string;
  age?: number;
  nationality: string;
  careerGoals?: number;
  careerAssists?: number;
  internationalAppearances?: number;
  internationalGoals?: number;
  majorAchievements: string[];
  careerSummary: string;
  preferredPosition?: string;
  preferredFoot?: string;
  careerTimeline?: Array<{ team: string; years: string; appearances?: number; goals?: number }>;
  latestTransfer?: { fromTeam: string; toTeam: string; date: string; fee: string };
  _source?: string;
  _lastVerified?: string;
  _imageUrl?: string;
}

export interface Team {
  name: string;
  shortName?: string;
  tla?: string;
  crest?: string;
  type: 'club' | 'national';
  country: string;
  stadium?: string;
  currentCoach: string;
  foundedYear?: number;
  website?: string;
  venue?: string;
  summary?: string;
  majorAchievements: {
    worldCup?: string[];
    international?: string[];
    continental?: string[];
    domestic?: string[];
  };
  _source?: string;
  _lastVerified?: string;
  _confidence?: number;
  _verified?: boolean;
}

export interface GROQSearchResponse {
  players: Player[];
  teams: Team[];
  youtubeQuery: string;
  error?: string;
  message?: string;
  _metadata?: {
    source: string;
    confidence: number;
    season: string;
    verified: boolean;
    hasSquad?: boolean;
    squadCount?: number;
    warning?: string;
    verificationSteps?: string[];
    originalQuery?: string;
    correctedQuery?: string;
  };
}
export type SearchResponse = GROQSearchResponse;

// ============================================================================
// CONFIGURATION
// ============================================================================

// Season rolls over in July: Dec 2026 -> "2026/2027"
const now = new Date();
const seasonStart = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
const CURRENT_SEASON = `${seasonStart}/${seasonStart + 1}`;
const SEASON_YEAR = String(now.getFullYear());
const CACHE_TTL = 30 * 60 * 1000;

const cache = new Map<string, { data: GROQSearchResponse; timestamp: number }>();

// ============================================================================
// AI (via /api/ai)
// ============================================================================

interface LookupResult {
  _grounded?: boolean;
  _wikiTitle?: string;
  kind: 'player' | 'club' | 'national' | 'unknown';
  name: string;
  country?: string;
  confidence: number;
  player?: {
    position: string;
    preferredPosition?: string;
    preferredFoot?: string;
    currentTeam: string;
    birthDate?: string;
    nationality: string;
    careerGoals?: number | null;
    careerAssists?: number | null;
    internationalAppearances?: number | null;
    internationalGoals?: number | null;
    majorAchievements?: string[];
    careerSummary: string;
    careerTimeline?: Array<{ team: string; years: string }>;
    latestTransfer?: { fromTeam: string; toTeam: string; date: string; fee: string };
  };
  team?: {
    coach: string;
    stadium?: string;
    foundedYear?: number | null;
    summary: string;
    worldCup?: string[];
    continental?: string[];
    domestic?: string[];
    international?: string[];
  };
}

async function callAI<T>(params: Record<string, string>): Promise<T | null> {
  try {
    // v= changes the URL whenever the server logic changes, so the CDN never serves old answers
    const res = await fetch(`/api/ai?${new URLSearchParams({ ...params, v: '10' }).toString()}`);
    if (!res.ok) {
      console.warn(`[AI] /api/ai ${params.task} -> ${res.status}`);
      return null;
    }
    const json = await res.json();
    return (json?.data as T) ?? null;
  } catch (err) {
    console.error('[AI] request failed', err);
    return null;
  }
}

const orUndef = (n: number | null | undefined) => (typeof n === 'number' ? n : undefined);

function playerFromLookup(l: LookupResult): Player {
  const p = l.player!;
  return {
    name: l.name,
    position: p.position || 'Unknown',
    preferredPosition: p.preferredPosition,
    preferredFoot: p.preferredFoot && p.preferredFoot !== 'Unknown' ? p.preferredFoot : undefined,
    currentTeam: p.currentTeam || 'Unknown',
    nationality: p.nationality || l.country || '',
    age: p.birthDate ? calculateAge(p.birthDate) : undefined,
    careerGoals: orUndef(p.careerGoals),
    careerAssists: orUndef(p.careerAssists),
    internationalAppearances: orUndef(p.internationalAppearances),
    internationalGoals: orUndef(p.internationalGoals),
    majorAchievements: p.majorAchievements || [],
    careerSummary: p.careerSummary || '',
    careerTimeline: p.careerTimeline?.length ? p.careerTimeline : undefined,
    latestTransfer: p.latestTransfer?.toTeam ? p.latestTransfer : undefined,
    _source: l._grounded ? 'Wikipedia + AI' : 'AI',
    _lastVerified: new Date().toISOString(),
  };
}

function achievementsFromLookup(l: LookupResult | null): Team['majorAchievements'] {
  const t = l?.team;
  return {
    worldCup: t?.worldCup || [],
    international: t?.international || [],
    continental: t?.continental || [],
    domestic: t?.domestic || [],
  };
}

async function generateAISquad(teamName: string, teamType: 'club' | 'national', language: string): Promise<Player[]> {
  const res = await callAI<{ source?: string; players: Array<{ name: string; position: string; nationality?: string; age?: number | null }> }>({
    task: 'squad',
    team: teamName,
    type: teamType,
    lang: language,
  });
  return (res?.players || []).map((p) => ({
    name: p.name,
    position: p.position || 'Unknown',
    nationality: p.nationality || '',
    age: orUndef(p.age),
    currentTeam: teamName,
    majorAchievements: [],
    careerSummary: `${p.name} plays for ${teamName}.`,
    _source: res?.source === 'Wikipedia' ? 'Wikipedia' : 'AI Generated',
    _lastVerified: new Date().toISOString(),
  }));
}

function meta(extra: Partial<NonNullable<GROQSearchResponse['_metadata']>>): GROQSearchResponse['_metadata'] {
  return { source: 'AI', confidence: 0, season: CURRENT_SEASON, verified: false, hasSquad: false, ...extra };
}

// ============================================================================
// PLAYER SEARCH
// ============================================================================

async function searchPlayer(query: string, lookup: LookupResult | null, steps: string[], language: string = 'en'): Promise<GROQSearchResponse> {
  if (lookup?.kind === 'player' && lookup.player) {
    const player = playerFromLookup(lookup);
    return {
      players: [player],
      teams: [],
      youtubeQuery: `${player.name} highlights ${SEASON_YEAR}`,
      _metadata: meta({
        source: lookup._grounded ? 'Wikipedia + AI' : 'AI',
        confidence: lookup.confidence,
        verified: !!lookup._grounded,
        warning: lookup._grounded ? undefined : 'AI-generated profile — figures may be out of date.',
        verificationSteps: steps,
        originalQuery: query,
        correctedQuery: lookup.name !== query ? lookup.name : undefined,
      }),
    };
  }

  steps.push('📚 Trying Wikipedia...');
  const wikiPlayer = await searchPlayerFromWikipedia(lookup?.name || query);
  if (wikiPlayer) {
    return {
      players: [wikiPlayer],
      teams: [],
      youtubeQuery: `${wikiPlayer.name} highlights ${SEASON_YEAR}`,
      _metadata: meta({ source: 'Wikipedia', confidence: 70, verificationSteps: steps, originalQuery: query }),
    };
  }

  return {
    players: [],
    teams: [],
    youtubeQuery: `${query} highlights ${SEASON_YEAR}`,
    error: language === 'es' ? `No se encontró al jugador "${query}".` : `Player "${query}" not found.`,
    _metadata: meta({ source: 'Not Found', verificationSteps: steps, originalQuery: query }),
  };
}

async function searchPlayerFromWikipedia(query: string): Promise<Player | null> {
  try {
    // Try with the query as-is
    let url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`;
    let response = await fetch(url);
    
    // If not found, try with " (footballer)" suffix
    if (!response.ok) {
      url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}%20(footballer)`;
      response = await fetch(url);
    }
    
    if (!response.ok) return null;
    
    const data = await response.json();
    if (!data.extract) return null;
    
    const extract = data.extract;
    
    // Extract player name from title
    const name = data.title || query;
    
    // Try to find position
    const positionKeywords = ['forward', 'midfielder', 'defender', 'goalkeeper', 'winger', 'striker'];
    let position = 'Unknown';
    for (const pos of positionKeywords) {
      if (extract.toLowerCase().includes(pos)) {
        position = pos.charAt(0).toUpperCase() + pos.slice(1);
        break;
      }
    }
    
    // Try to find nationality
    const nationalities = ['Spanish', 'French', 'German', 'Italian', 'English', 'Portuguese', 'Dutch', 'Brazilian', 'Argentine', 'Belgian', 'Croatian', 'Danish', 'Swedish', 'Norwegian', 'Polish', 'Austrian', 'Swiss', 'Turkish', 'Uruguayan', 'Colombian', 'Chilean', 'Mexican', 'American', 'Canadian', 'Japanese', 'Korean', 'Australian', 'Moroccan', 'Senegalese', 'Egyptian', 'Nigerian', 'Ghanaian', 'Cameroonian', 'Ivorian'];
    let nationality = '';
    for (const nat of nationalities) {
      if (extract.includes(nat)) {
        nationality = nat;
        break;
      }
    }
    
    // Try to extract age from birth date
    let age: number | undefined = undefined;
    const ageMatch = extract.match(/born (\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{4})/i);
    if (ageMatch) {
      const birthDate = new Date(ageMatch[1]);
      if (!isNaN(birthDate.getTime())) {
        age = new Date().getFullYear() - birthDate.getFullYear();
      }
    }
    
    return {
      name: name,
      position: position,
      nationality: nationality || '',
      age: age,
      currentTeam: 'Unknown',
      majorAchievements: [],
      careerSummary: extract.split('.')[0] + '.',
      _source: 'Wikipedia',
      _lastVerified: new Date().toISOString()
    };
    
  } catch (error) {
    console.error('[Wikipedia] Error:', error);
    return null;
  }
}

// ============================================================================
// SEARCH FOOTBALL DATA API (Dynamic - Any Team)
// ============================================================================

async function searchFootballDataAPI(teamName: string, country?: string): Promise<{ team: Team; players: Player[] } | null> {
  // The key lives on the server (football-proxy route); the browser never needs it.

  try {
    console.log(`📡 [Football Data API] Searching: ${teamName}`);
    
    const searchResponse = await fetch(
      `/api/football-proxy?endpoint=${encodeURIComponent('/teams?limit=500')}`
    );
    
    if (!searchResponse.ok) return null;
    
    const data = await searchResponse.json();
    const teams = data.teams || [];
    
    const queryLower = teamName.toLowerCase();
    let bestMatch = null;
    let bestScore = 0;
    
    for (const team of teams) {
      let score = 0;
      if (team.name?.toLowerCase() === queryLower) score = 100;
      else if (team.name?.toLowerCase().includes(queryLower)) score = 80;
      else if (team.shortName?.toLowerCase().includes(queryLower)) score = 70;
      else if (team.tla?.toLowerCase() === queryLower) score = 90;
      
      if (country && team.area?.name?.toLowerCase().includes(country.toLowerCase())) {
        score += 10;
      }
      
      // Penalize partial matches that are too short (like "Spain" matching "AC Port Of Spain")
      if (queryLower.length <= 4 && team.name?.toLowerCase().includes(queryLower) && team.name?.toLowerCase() !== queryLower) {
        score -= 50; // Reduce score for partial matches on short queries
      }
      
      if (score > bestScore) {
        bestScore = score;
        bestMatch = team;
      }
    }
    
    if (!bestMatch || bestScore < 60) {
      console.log(`[Football Data API] No match found for: ${teamName}`);
      return null;
    }
    
    console.log(`✅ [Football Data API] Found: ${bestMatch.name}`);
    
    const teamResponse = await fetch(
      `/api/football-proxy?endpoint=/teams/${bestMatch.id}`
    );
    
    if (!teamResponse.ok) return null;
    
    const teamDetails = await teamResponse.json();
    
    const team: Team = {
      name: teamDetails.name,
      shortName: teamDetails.shortName,
      tla: teamDetails.tla,
      crest: teamDetails.crest,
      type: teamDetails.type === 'NATIONAL' ? 'national' : 'club',
      country: teamDetails.area?.name || '',
      stadium: teamDetails.venue,
      currentCoach: teamDetails.coach?.name || 'Information not available',
      foundedYear: teamDetails.founded,
      website: teamDetails.website,
      venue: teamDetails.venue,
      majorAchievements: {},
      _source: 'Football Data API',
      _verified: true,
      _confidence: bestScore,
      _lastVerified: new Date().toISOString()
    };
    
    const players: Player[] = (teamDetails.squad || []).map((player: any) => ({
      id: player.id?.toString(),
      name: player.name,
      currentTeam: team.name,
      position: player.position || 'Unknown',
      age: player.dateOfBirth ? calculateAge(player.dateOfBirth) : undefined,
      nationality: player.nationality || '',
      careerGoals: undefined,
      careerAssists: undefined,
      majorAchievements: [],
      careerSummary: `${player.name} plays for ${team.name}.`,
      _source: 'Football Data API',
      _lastVerified: new Date().toISOString()
    }));
    
    console.log(`✅ Retrieved ${players.length} players`);
    return { team, players };
    
  } catch (error) {
    console.error('[Football Data API] Error:', error);
    return null;
  }
}

// ============================================================================
// SEARCH BSD API (Dynamic - Any Team)
// ============================================================================

async function searchBSDAPI(teamName: string, teamType: 'club' | 'national'): Promise<{ team: Team; players: Player[] } | null> {
  try {
    console.log(`📡 [BSD API] Searching: ${teamName}`);
    
    const searchTerms = [teamName];
    if (teamType === 'national') {
      searchTerms.push(teamName.replace(' national team', ''));
    }
    
    let teamData = null;
    let bestMatchScore = 0;
    
    for (const term of searchTerms) {
      const response = await fetch(
        `/api/bsd-proxy?endpoint=/teams/?name=${encodeURIComponent(term)}`
      );
      
      if (response.ok) {
        const data = await response.json();
        if (data.results && data.results.length > 0) {
          const queryLower = term.toLowerCase();
          // Find the best match, not just the first
          for (const team of data.results) {
            let score = 0;
            if (team.name?.toLowerCase() === queryLower) score = 100;
            else if (team.name?.toLowerCase().includes(queryLower)) {
              // Penalize partial matches on short queries
              if (queryLower.length <= 4 && team.name?.toLowerCase() !== queryLower) {
                score = 30;
              } else {
                score = 70;
              }
            }
            
            // Boost if it's a national team and we're looking for one
            if (teamType === 'national' && team.type === 'national') {
              score += 20;
            }
            
            // Boost if it's a club and we're looking for one
            if (teamType === 'club' && team.type !== 'national') {
              score += 10;
            }
            
            if (score > bestMatchScore) {
              bestMatchScore = score;
              teamData = team;
            }
          }
        }
      }
    }
    
    if (!teamData || bestMatchScore < 50) {
      console.log(`[BSD API] No team found`);
      return null;
    }
    
    console.log(`✅ [BSD API] Found: ${teamData.name}`);
    
    // Fetch players
    const playersResponse = await fetch(
      `/api/bsd-proxy?endpoint=/players/?team_id=${teamData.id}&limit=50`
    );
    
    let players: Player[] = [];
    if (playersResponse.ok) {
      const playersResult = await playersResponse.json();
      if (playersResult.results) {
        players = playersResult.results.map((player: any) => ({
          id: player.id?.toString(),
          name: player.name || 'Unknown',
          currentTeam: teamData.name,
          position: player.position || player.specific_position || 'Unknown',
          age: player.date_of_birth ? calculateAge(player.date_of_birth) : undefined,
          nationality: player.nationality || '',
          careerGoals: undefined,
          careerAssists: undefined,
          majorAchievements: [],
          careerSummary: `${player.name} plays for ${teamData.name}.`,
          _source: 'BSD API',
          _lastVerified: new Date().toISOString()
        }));
      }
    }
    
    const isNational = teamData.type === 'national' || teamType === 'national';
    
    const team: Team = {
      name: teamData.name,
      shortName: teamData.short_name,
      crest: `https://sports.bzzoiro.com/img/team/${teamData.id}/`,
      type: isNational ? 'national' : 'club',
      country: teamData.country || '',
      stadium: teamData.venue_id ? `Venue ID: ${teamData.venue_id}` : 'Not specified',
      currentCoach: 'Information not available',
      foundedYear: undefined,
      majorAchievements: {},
      _source: 'BSD API',
      _verified: true,
      _confidence: bestMatchScore,
      _lastVerified: new Date().toISOString()
    };
    
    return { team, players };
    
  } catch (error) {
    console.error('[BSD API] Error:', error);
    return null;
  }
}


// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function calculateAge(dateOfBirth: string): number | undefined {
  if (!dateOfBirth) return undefined;
  try {
    const birthDate = new Date(dateOfBirth);
    if (isNaN(birthDate.getTime())) return undefined;
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDiff = today.getMonth() - birthDate.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) age--;
    if (age < 15 || age > 50) return undefined;
    return age;
  } catch {
    return undefined;
  }
}


// ============================================================================
// MAIN SEARCH (one AI call, then verified APIs for squads)
// ============================================================================

async function searchEntity(query: string, mode: 'player' | 'team', language: string): Promise<GROQSearchResponse> {
  const steps: string[] = [`Original query: "${query}"`, '🤖 AI identifying query...'];

  // Single AI call: classification + profile data
  const lookup = await callAI<LookupResult>({ task: 'lookup', q: query.trim().toLowerCase(), mode, lang: language });

  if (lookup) steps.push(`✅ Identified: ${lookup.name} (${lookup.kind})`);
  else steps.push('⚠️ AI unavailable, falling back to data APIs');

  if (lookup?.kind === 'unknown') {
    return {
      players: [],
      teams: [],
      youtubeQuery: `${query} football`,
      error: language === 'es' ? `No se encontró ningún jugador o equipo de fútbol para "${query}".` : `No football player or team found for "${query}".`,
      _metadata: meta({ source: 'Not Found', verificationSteps: steps, originalQuery: query }),
    };
  }

  const isPlayer = lookup ? lookup.kind === 'player' : mode === 'player';
  if (isPlayer) return searchPlayer(query, lookup, steps, language);

  const name = lookup?.name || query;
  const teamType: 'club' | 'national' = lookup?.kind === 'national' ? 'national' : 'club';
  let result: { team: Team; players: Player[] } | null = null;
  let source = '';

  // Verified squad data first
  steps.push('📡 Trying Football Data API...');
  result = await searchFootballDataAPI(name, lookup?.country);
  if (result) source = 'Football Data API';

  if (!result && !lookup?._grounded) {
    steps.push('📡 Trying BSD API...');
    result = await searchBSDAPI(name, teamType);
    if (result) source = 'BSD API';
  }

  if (result) {
    steps.push(`✅ Found via ${source}`);
    const t = result.team;
    // Fill gaps from the AI lookup (coach, summary, honours) — no extra call
    if (lookup?.team) {
      if (lookup._grounded || !t.currentCoach || t.currentCoach === 'Information not available') {
        t.currentCoach = lookup.team.coach || t.currentCoach;
      }
      if (!t.stadium || t.stadium.startsWith('Venue ID')) t.stadium = lookup.team.stadium || t.stadium;
      if (!t.foundedYear) t.foundedYear = orUndef(lookup.team.foundedYear);
      t.summary = lookup.team.summary;
      t.majorAchievements = achievementsFromLookup(lookup);
    }
    if (result.players.length === 0) {
      steps.push('📚 Squad from Wikipedia...');
      // Use the Wikipedia article title: "Argentina" is the country's article, not the team's
      result.players = await generateAISquad(lookup?._wikiTitle || t.name, t.type, language);
    }
    return {
      players: result.players,
      teams: [t],
      youtubeQuery: `${t.name} highlights ${SEASON_YEAR}`,
      _metadata: meta({
        source,
        confidence: 85,
        verified: true,
        hasSquad: result.players.length > 0,
        squadCount: result.players.length,
        verificationSteps: steps,
        originalQuery: query,
        correctedQuery: name !== query ? name : undefined,
      }),
    };
  }

  if (!lookup) {
    return {
      players: [],
      teams: [],
      youtubeQuery: `${query} football`,
      error: language === 'es' ? 'La búsqueda no está disponible en este momento. Inténtalo de nuevo.' : 'Search is temporarily unavailable. Please try again.',
      _metadata: meta({ source: 'Error', verificationSteps: steps, originalQuery: query }),
    };
  }

  // No API data: build the team from AI
  steps.push(lookup._grounded ? '📚 Team from Wikipedia, squad from Wikipedia...' : '🤖 No API data, using AI for team and squad...');
  const aiTeam: Team = {
    name,
    type: teamType,
    country: lookup.country || '',
    currentCoach: lookup.team?.coach || 'Information not available',
    stadium: lookup.team?.stadium,
    foundedYear: orUndef(lookup.team?.foundedYear),
    summary: lookup.team?.summary,
    majorAchievements: achievementsFromLookup(lookup),
    _source: lookup._grounded ? 'Wikipedia + AI' : 'AI',
    _verified: !!lookup._grounded,
    _confidence: lookup.confidence,
  };
  const aiPlayers = await generateAISquad(lookup._wikiTitle || name, teamType, language);

  return {
    players: aiPlayers,
    teams: [aiTeam],
    youtubeQuery: `${name} highlights ${SEASON_YEAR}`,
    _metadata: meta({
      confidence: lookup.confidence,
      hasSquad: aiPlayers.length > 0,
      squadCount: aiPlayers.length,
      source: lookup._grounded ? 'Wikipedia + AI' : 'AI',
      verified: !!lookup._grounded,
      warning: lookup._grounded ? undefined : 'Team data generated by AI — may not be accurate',
      verificationSteps: steps,
      originalQuery: query,
      correctedQuery: name !== query ? name : undefined,
    }),
  };
}

// ============================================================================
// EXPORTED FUNCTIONS
// ============================================================================

export const searchFootball = async (
  query: string,
  language: string = 'en',
  bustCache: boolean = false,
  isTeamSearch: boolean = true
): Promise<GROQSearchResponse> => {
  const mode = isTeamSearch ? 'team' : 'player';
  const cacheKey = `${query.trim().toLowerCase()}_${mode}_${language}`;

  if (!bustCache && cache.has(cacheKey)) {
    const cached = cache.get(cacheKey)!;
    if (Date.now() - cached.timestamp < CACHE_TTL) return cached.data;
  }

  try {
    const result = await searchEntity(query, mode, language);
    if (!result.error) cache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } catch (error: any) {
    console.error('[Search] error:', error);
    return {
      players: [],
      teams: [],
      youtubeQuery: `${query} football`,
      error: language === 'es' ? 'La búsqueda falló. Inténtalo de nuevo.' : 'Search failed. Please try again.',
      _metadata: meta({ source: 'Error' }),
    };
  }
};

// Backwards-compatible name used by app/page.tsx and app/teams/page.tsx
export const searchWithGROQ = searchFootball;

export const getHistoricalPlayers = async (): Promise<Player[]> => [];

export const clearSearchCache = () => {
  cache.clear();
};

export const getCurrentSeason = () => CURRENT_SEASON;
