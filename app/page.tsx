// app/page.tsx
'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { searchWithGROQ, Player, Team, clearSearchCache } from '@/services/groqService';
import EnhancedSearchResults from '@/components/EnhancedSearchResults';
import { useTranslation } from '@/hooks/useTranslation';

interface SearchResult {
  players: Player[];
  teams: Team[];
  youtubeQuery: string;
  error?: string;
  message?: string;
  _metadata?: any;
}

export default function HomePage() {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'player' | 'team'>('player');
  const [comingFromGroup, setComingFromGroup] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  
  const searchParams = useSearchParams();
  const router = useRouter();
  const { t, language } = useTranslation();
  
  const tr = (en: string, es: string) => (language === 'es' ? es : en);
  // The language state is still 'en' during the first render, so searches started from a URL
  // (?search=...) went out in English. Read the saved choice at the moment of the search instead.
  const currentLanguage = (): string => {
    try {
      const saved = typeof window !== 'undefined' ? localStorage.getItem('futbolai-language') : null;
      if (saved === 'es' || saved === 'en') return saved;
    } catch {}
    return language;
  };

  const hasAutoSearchedRef = useRef(false);
  const lastSearchTimeRef = useRef<number>(0);

  // Simple team detection
  const detectTeamSearch = (query: string): boolean => {
    const queryLower = query.toLowerCase().trim();
    
    // Country names (national teams)
    const countries = [
      'argentina', 'brazil', 'uruguay', 'france', 'england', 'germany', 'spain', 
      'italy', 'portugal', 'netherlands', 'japan', 'morocco', 'mexico', 'usa',
      'venezuela', 'chile', 'colombia', 'ecuador', 'paraguay', 'peru'
    ];
    
    if (countries.some(country => queryLower.includes(country))) return true;
    
    // Team indicators
    const indicators = ['fc', 'united', 'city', 'cf', 'afc', 'as', 'real', 'fcb', 'ac'];
    // whole words only, so "Lucas" or "Isaac" don't count as teams
    const words = queryLower.split(/\s+/);
    if (indicators.some(indicator => words.includes(indicator))) return true;
    
    return false;
  };

  // Cache management
  const CACHE_PREFIX = 'fai_v10_'; // bump when search logic changes; old cached entries are ignored
  const cacheKeyFor = (query: string, team: boolean) =>
    `${CACHE_PREFIX}${query.trim().toLowerCase()}_${team ? 'team' : 'player'}_${currentLanguage()}`;

  const getCachedResult = (query: string, team: boolean): SearchResult | null => {
    try {
      if (typeof window === 'undefined') return null;
      
      const cacheKey = cacheKeyFor(query, team);
      const cached = localStorage.getItem(cacheKey);
      if (!cached) return null;
      
      const cacheItem: any = JSON.parse(cached);
      const now = Date.now();
      
      // Cache valid for 30 minutes
      if (now - cacheItem.timestamp < 30 * 60 * 1000 && cacheItem.language === currentLanguage()) {
        return cacheItem.data;
      }
      
      localStorage.removeItem(cacheKey);
      return null;
    } catch (err) {
      return null;
    }
  };

  const setCachedResult = (query: string, data: SearchResult, team: boolean) => {
    try {
      if (typeof window === 'undefined') return;
      
      const cacheKey = cacheKeyFor(query, team);
      const cacheItem = {
        data,
        timestamp: Date.now(),
        language: currentLanguage()
      };
      localStorage.setItem(cacheKey, JSON.stringify(cacheItem));
    } catch (err) {
      // Silent fail
    }
  };

  const clearAllCache = () => {
    try {
      if (typeof window === 'undefined') return;
      
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith('search_cache_') || key?.startsWith('fai_')) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach(key => localStorage.removeItem(key));
      
      clearSearchCache();
      
      setSearchResults(null);
      setSearchError(tr('Cache cleared successfully.', 'Caché borrada correctamente.'));
      
      setTimeout(() => {
        setSearchError(null);
      }, 3000);
      
    } catch (err) {
      // Silent fail
    }
  };

  // Auto-search from URL params
  useEffect(() => {
    const groupParam = searchParams.get('group');
    const searchParam = searchParams.get('search');
    
    if (groupParam) setComingFromGroup(groupParam);
    
    if (searchParam && !hasAutoSearchedRef.current) {
      const now = Date.now();
      if (now - lastSearchTimeRef.current > 2000) {
        setSearchQuery(searchParam);
        const isTeam = detectTeamSearch(searchParam);
        setActiveTab(isTeam ? 'team' : 'player');
        hasAutoSearchedRef.current = true;
        lastSearchTimeRef.current = now;
        
        setTimeout(() => {
          handleSearchWithCache(searchParam, false, isTeam);
        }, 300);
      }
    }
  }, [searchParams]);

  // Main search function
  const handleSearchWithCache = async (query: string, forceFresh: boolean = false, teamMode?: boolean) => {
    if (!query.trim()) return;
    
    setLoading(true);
    setSearchError(null);
    setSearchResults(null);
    
    try {
      // teamMode is passed explicitly when the tab is switched in the same click (state is not updated yet)
      const isTeamSearch = teamMode ?? activeTab === 'team';
      
      console.log(`🔍 Searching: "${query}" as ${isTeamSearch ? 'TEAM' : 'PLAYER'}`);
      
      let result = null;
      
      if (!forceFresh) {
        result = getCachedResult(query, isTeamSearch);
      }
      
      if (!result) {
        result = await searchWithGROQ(query, currentLanguage(), forceFresh, isTeamSearch);
        if (result && !result.error) {
          setCachedResult(query, result, isTeamSearch);
        }
      }
      
      if (result.error) {
        setSearchError(result.error);
      } else {
        setSearchResults({
          ...result,
          players: result.players || [],
          teams: result.teams || []
        });
        setLastRefreshed(new Date());
      }
    } catch (error: any) {
      console.error('Search error:', error);
      setSearchError(tr('Search failed. Please try again.', 'La búsqueda falló. Inténtalo de nuevo.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    handleSearchWithCache(searchQuery);
  };

  const handleRefreshSearch = () => {
    if (searchQuery) handleSearchWithCache(searchQuery, true);
  };

  const handleBackToGroup = () => {
    if (comingFromGroup) {
      router.push(`/world-cup?group=${comingFromGroup}`);
    } else {
      router.push('/world-cup');
    }
  };

  const navigateToFantasyOdds = () => {
    router.push('/fantasy-odds');
  };

  const handleExampleSearch = (term: string) => {
    setSearchQuery(term);
    const isTeam = activeTab === 'team' || detectTeamSearch(term);
    setActiveTab(isTeam ? 'team' : 'player');
    handleSearchWithCache(term, false, isTeam);
  };

  const exampleSearches = {
    player: [
      { term: 'Lionel Messi', emoji: '🇦🇷' },
      { term: 'Cristiano Ronaldo', emoji: '🇵🇹' },
      { term: 'Kylian Mbappé', emoji: '🇫🇷' },
      { term: 'Erling Haaland', emoji: '🇳🇴' },
      { term: 'Vinícius Júnior', emoji: '🇧🇷' }
    ],
    team: [
      { term: 'Real Madrid', emoji: '⚪' },
      { term: 'Manchester City', emoji: '🔵' },
      { term: 'Argentina', emoji: '🇦🇷' },
      { term: 'Brazil', emoji: '🇧🇷' }
    ]
  };

  const getSearchPlaceholder = () => {
    return activeTab === 'team' 
      ? tr('Search for a team (e.g., "Brazil", "Real Madrid")', 'Busca un equipo (ej.: "Brasil", "Real Madrid")')
      : tr('Search for a player (e.g., "Lionel Messi")', 'Busca un jugador (ej.: "Lionel Messi")');
  };

  return (
    <div className="min-h-screen bg-gradient-to-b from-gray-50 to-blue-50">
      <div className="max-w-7xl mx-auto px-4 py-8">
        {comingFromGroup && (
          <div className="mb-6 bg-gradient-to-r from-blue-50 to-green-50 border border-blue-200 rounded-xl p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center">
                <div className="w-10 h-10 bg-gradient-to-r from-blue-600 to-green-500 rounded-xl flex items-center justify-center mr-3">
                  <span className="text-xl">⚽</span>
                </div>
                <div>
                  <h3 className="font-bold text-gray-800">
                    {tr('Viewing group', 'Viendo el grupo')} {comingFromGroup}
                  </h3>
                  <p className="text-gray-600 text-sm">{tr('World Cup 2026 group stage', 'Fase de grupos del Mundial 2026')}</p>
                </div>
              </div>
              <button
                onClick={handleBackToGroup}
                className="flex items-center justify-center px-4 py-2 bg-gradient-to-r from-blue-600 to-green-500 text-white rounded-lg hover:opacity-90 transition font-medium"
              >
                {tr('← Back to Group', '← Volver al grupo')}
              </button>
            </div>
          </div>
        )}

        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold text-gray-900 mb-3">
            FutbolAI ⚽
          </h1>
          <p className="text-lg text-gray-600 mb-6 max-w-3xl mx-auto">
            {tr('AI-powered football analytics with verified data sources', 'Análisis de fútbol con IA y fuentes de datos verificadas')}
          </p>
          <div className="flex flex-wrap justify-center gap-2 mb-6">
            <span className="px-3 py-1 bg-blue-100 text-blue-700 rounded-full text-sm font-medium">
              {tr('🤖 AI Analysis', '🤖 Análisis IA')}
            </span>
            <span className="px-3 py-1 bg-green-100 text-green-700 rounded-full text-sm font-medium">
              {tr('📊 Verified Data', '📊 Datos verificados')}
            </span>
            <span className="px-3 py-1 bg-purple-100 text-purple-700 rounded-full text-sm font-medium">
              {tr('🎲 Fantasy & Odds', '🎲 Fantasía y cuotas')}
            </span>
            <span className="px-3 py-1 bg-red-100 text-red-700 rounded-full text-sm font-medium">
              {tr('📺 Highlights', '📺 Destacados')}
            </span>
          </div>
        </div>

        <div className="max-w-3xl mx-auto mb-8">
          <div className="flex justify-center mb-6">
            <div className="inline-flex rounded-lg border border-gray-300 bg-white p-1">
              <button
                onClick={() => setActiveTab('player')}
                className={`px-4 py-2 rounded-md text-sm font-medium transition ${
                  activeTab === 'player' ? 'bg-blue-600 text-white' : 'text-gray-700 hover:bg-gray-100'
                }`}
              >
                {tr('👤 Player Search', '👤 Buscar jugadores')}
              </button>
              <button
                onClick={() => setActiveTab('team')}
                className={`px-4 py-2 rounded-md text-sm font-medium transition ${
                  activeTab === 'team' ? 'bg-blue-600 text-white' : 'text-gray-700 hover:bg-gray-100'
                }`}
              >
                {tr('🏟️ Team Search', '🏟️ Buscar equipos')}
              </button>
            </div>
          </div>

          <form onSubmit={handleSearch} className="relative">
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={getSearchPlaceholder()}
                className="flex-1 px-4 py-3 text-gray-900 bg-white border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                disabled={loading}
                autoFocus
              />
              <button
                type="submit"
                disabled={loading || !searchQuery.trim()}
                className="px-6 py-3 bg-blue-600 text-white font-semibold rounded-xl hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? tr('Searching...', 'Buscando...') : tr('Search', 'Buscar')}
              </button>
            </div>
          </form>

          {(searchResults || searchQuery) && !loading && (
            <div className="mt-4 flex flex-wrap gap-2 justify-center">
              <button
                onClick={handleRefreshSearch}
                disabled={loading}
                className="px-3 py-1.5 text-sm bg-blue-100 text-blue-700 rounded-lg hover:bg-blue-200 transition"
              >
                {tr('🔄 Refresh Data', '🔄 Actualizar datos')}
              </button>
              <button
                onClick={clearAllCache}
                className="px-3 py-1.5 text-sm bg-red-100 text-red-700 rounded-lg hover:bg-red-200 transition"
              >
                {tr('🗑️ Clear Cache', '🗑️ Borrar caché')}
              </button>
            </div>
          )}

          <div className="mt-6">
            <p className="text-gray-500 text-sm text-center mb-3">{tr('Try these examples:', 'Prueba estos ejemplos:')}</p>
            <div className="flex flex-wrap justify-center gap-2">
              {exampleSearches[activeTab].map(({ term, emoji }) => (
                <button
                  key={term}
                  onClick={() => handleExampleSearch(term)}
                  className="px-3 py-2 text-sm bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition"
                >
                  {emoji} {language === 'es' && term === 'Brazil' ? 'Brasil' : term}
                </button>
              ))}
            </div>
          </div>
        </div>

        {searchError && !loading && (
          <div className="max-w-3xl mx-auto bg-red-50 border border-red-200 rounded-xl p-6 mb-8">
            <div className="flex items-start">
              <div className="flex-shrink-0 pt-1">
                <span className="text-red-500">⚠️</span>
              </div>
              <div className="ml-3">
                <h3 className="font-medium text-red-800">{tr('Search Error', 'Error de búsqueda')}</h3>
                <p className="text-red-700 mt-1">{searchError}</p>
                <button
                  onClick={() => setSearchError(null)}
                  className="mt-3 text-sm text-red-800 hover:text-red-900"
                >
                  {tr('Dismiss', 'Cerrar')}
                </button>
              </div>
            </div>
          </div>
        )}

        {loading && (
          <div className="max-w-3xl mx-auto text-center py-12">
            <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
            <p className="mt-4 text-gray-600">
              {activeTab === 'team' ? tr('Analyzing team data...', 'Analizando datos del equipo...') : tr('Analyzing player data...', 'Analizando datos del jugador...')}
            </p>
          </div>
        )}

        {searchResults && !loading && (
          <EnhancedSearchResults
            players={searchResults.players || []}
            teams={searchResults.teams || []}
            youtubeQuery={searchResults.youtubeQuery || ''}
            searchTerm={searchQuery}
            _metadata={searchResults._metadata || {}}
          />
        )}

        {!searchResults && !loading && !searchError && (
          <div className="max-w-6xl mx-auto mt-12">
            <h2 className="text-2xl font-bold text-center text-gray-800 mb-8">
              {tr('Football Intelligence Platform', 'Plataforma de inteligencia futbolística')}
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <a 
                href="/world-cup" 
                className="bg-white rounded-xl shadow-lg p-6 text-center hover:shadow-xl transition border border-gray-200"
              >
                <div className="text-blue-600 text-4xl mb-4">⚽</div>
                <h3 className="text-xl font-bold text-gray-800 mb-3">{tr('World Cup 2026', 'Mundial 2026')}</h3>
                <p className="text-gray-600 mb-4">{tr('Groups, schedule, and team analysis', 'Grupos, calendario y análisis de equipos')}</p>
                <div className="inline-block px-4 py-2 bg-blue-600 text-white rounded-lg font-medium">
                  {tr('View Schedule', 'Ver calendario')}
                </div>
              </a>
              
              <button
                onClick={navigateToFantasyOdds}
                className="bg-white rounded-xl shadow-lg p-6 text-center hover:shadow-xl transition border border-gray-200 cursor-pointer"
              >
                <div className="text-purple-600 text-4xl mb-4">🎲</div>
                <h3 className="text-xl font-bold text-gray-800 mb-3">{tr('AI Fantasy & Odds', 'Fantasía y cuotas IA')}</h3>
                <p className="text-gray-600 mb-4">{tr('Match predictions and betting analysis', 'Predicciones de partidos (demo)')}</p>
                <div className="inline-block px-4 py-2 bg-purple-600 text-white rounded-lg font-medium">
                  {tr('View Predictions', 'Ver predicciones')}
                </div>
              </button>
              
              <a 
                href="/highlights" 
                className="bg-white rounded-xl shadow-lg p-6 text-center hover:shadow-xl transition border border-gray-200"
              >
                <div className="text-green-600 text-4xl mb-4">📊</div>
                <h3 className="text-xl font-bold text-gray-800 mb-3">{tr('Match Highlights', 'Resultados y partidos')}</h3>
                <p className="text-gray-600 mb-4">{tr('Latest results and live scores', 'Últimos resultados y próximos partidos')}</p>
                <div className="inline-block px-4 py-2 bg-green-600 text-white rounded-lg font-medium">
                  {tr('View Matches', 'Ver partidos')}
                </div>
              </a>
            </div>

            <div className="mt-8 bg-gradient-to-r from-blue-50 to-green-50 border border-blue-200 rounded-xl p-6">
              <div className="flex items-start">
                <div className="flex-shrink-0 pt-1">
                  <span className="text-2xl">✅</span>
                </div>
                <div className="ml-4">
                  <h3 className="text-lg font-bold text-gray-800">{tr('Verified Data Sources', 'Fuentes de datos verificadas')}</h3>
                  <p className="text-gray-600 mt-1">
                    {tr('We use verified sources (Wikipedia, football-data.org) first; AI only organises that data into profiles and summaries.', 'Usamos primero fuentes verificadas (Wikipedia, football-data.org); la IA solo organiza esos datos en perfiles y resúmenes.')}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <span className="px-2 py-1 bg-blue-100 text-blue-700 rounded text-xs">football-data.org</span>
                    <span className="px-2 py-1 bg-green-100 text-green-700 rounded text-xs">Wikipedia</span>
                    <span className="px-2 py-1 bg-yellow-100 text-yellow-700 rounded text-xs">{tr('AI Enhancement', 'Mejora con IA')}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="mt-12 pt-8 border-t border-gray-200">
          <div className="text-center text-gray-500 text-sm">
            <p className="mb-2">
              ⚽ <span className="font-medium">{tr('FutbolAI - Your football analytics companion', 'FutbolAI - Tu compañero de análisis futbolístico')}</span>
            </p>
            <p className="text-gray-400">
              {tr('Powered by verified data sources and AI analysis', 'Con fuentes de datos verificadas y análisis IA')}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}