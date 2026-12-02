import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { ItemFilters, PublicStats, Source, Story, StoriesResponse, StoryFacets } from '../services/api';
import { publicApi } from '../services/api';
// Socket 订阅已移至 App.tsx，按需连接
import { summarizeHealth } from '../utils/stats';

const EMPTY_SOURCES: Source[] = [];
const EMPTY_STORIES: Story[] = [];
const EMPTY_FACETS: StoryFacets = { byGame: {}, byCategory: {}, byFollowCategory: {}, byImportance: {} };

type FeedState = { query: ItemFilters; data?: StoriesResponse; pending: boolean; error?: string };

type ShowToast = (type: 'success' | 'error', message: string) => void;

export function usePublicData(showToast: ShowToast, loadDashboard: boolean) {
  const [feed, setFeed] = useState<FeedState | null>(null);
  const [summaryStories, setSummaryStories] = useState<Story[]>([]);
  const [loadedSources, setSources] = useState<Source[] | null>(null);
  const sources = loadedSources ?? EMPTY_SOURCES;
  const [stats, setStats] = useState<PublicStats | null>(null);
  const [allFacets, setAllFacets] = useState(EMPTY_FACETS);
  const [sourceFilter, setSourceFilter] = useState<string[]>([]);
  const [categoryGroup, setCategoryGroup] = useState<'game' | 'follow' | ''>('');
  const [category, setCategory] = useState('');
  const [filters, setFilters] = useState({ importance: '', q: '' });
  const [page, setPage] = useState(1);
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const activeFeed = useRef<AbortController | null>(null);
  const activeOverview = useRef<AbortController | null>(null);

  // Ref to track whether the next load should scroll to top after data arrives
  const scrollToTopRef = useRef(false);

  // Mark scroll-to-top before any state update that triggers loadPublicData
  const markScrollToTop = useCallback(() => { scrollToTopRef.current = true; }, []);

  const setPageAndScroll = useCallback((p: number) => {
    markScrollToTop();
    setPage(p);
  }, [markScrollToTop]);

  const setSourceFilterAndScroll = useCallback((v: string[]) => {
    markScrollToTop();
    setSourceFilter(v);
    setPage(1);
  }, [markScrollToTop]);

  const setCategoryGroupAndScroll = useCallback((v: 'game' | 'follow' | '') => {
    markScrollToTop();
    setCategoryGroup(v);
    setCategory('');
    setPage(1);
  }, [markScrollToTop]);

  const setCategoryAndScroll = useCallback((v: string) => {
    markScrollToTop();
    setCategory(v);
    setPage(1);
  }, [markScrollToTop]);

  const setFiltersAndScroll = useCallback((v: React.SetStateAction<{ importance: string; q: string }>) => {
    markScrollToTop();
    setFilters(v);
    setPage(1);
  }, [markScrollToTop]);

  const query = useMemo(() => {
    const apiFilters: ItemFilters = { limit: 20, page };
    if (sourceFilter.length > 0) {
      const uids = sourceFilter.filter(s => /^\d+$/.test(s));
      const games = sourceFilter.filter(s => !/^\d+$/.test(s));
      if (uids.length > 0 && games.length === 0) {
        apiFilters.sourceUid = uids;
        apiFilters.followGroup = 'follow';
      } else if (games.length > 0 && uids.length === 0) {
        apiFilters.game = games;
      }
    }
    if (category) apiFilters.category = category;
    if (categoryGroup) apiFilters.followGroup = categoryGroup;
    if (filters.importance) apiFilters.importance = filters.importance;
    if (filters.q) apiFilters.q = filters.q;
    return apiFilters;
  }, [sourceFilter, categoryGroup, category, filters.importance, filters.q, page]);
  const unfiltered = !sourceFilter.length && !categoryGroup && !category && !filters.importance && !filters.q;

  const loadFeed = useCallback(async () => {
    if (!loadDashboard) return;
    activeFeed.current?.abort();
    const controller = new AbortController();
    activeFeed.current = controller;
    const { signal } = controller;
    setFeed(last => ({ query, pending: true, data: last?.query === query ? last.data : undefined }));
    try {
      const data = await publicApi.getStories(query, signal);
      if (signal.aborted) return;
      setFeed({ query, pending: false, data });
      if (unfiltered) setAllFacets(data.facets);

      // Scroll to top after data loads if requested
      if (scrollToTopRef.current) {
        scrollToTopRef.current = false;
        requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
      }
    } catch (error) {
      if (signal.aborted) return;
      scrollToTopRef.current = false;
      const message = error instanceof Error ? error.message : '请求失败';
      setFeed(last => ({ query, pending: false, error: message, data: last?.query === query ? last.data : undefined }));
    }
  }, [query, unfiltered, loadDashboard]);

  const loadOverview = useCallback(async () => {
    activeOverview.current?.abort();
    const controller = new AbortController();
    activeOverview.current = controller;
    const { signal } = controller;
    setSourcesLoading(true);
    const sourcesRequest = publicApi.getSources(signal).then(data => {
      if (!signal.aborted) setSources(data);
    }).catch(() => {
      // Keep the last known works selectable after a transient error.
    }).finally(() => { if (!signal.aborted) setSourcesLoading(false); });
    if (!loadDashboard) {
      await sourcesRequest;
      return;
    }
    const games = sourceFilter.filter(s => !/^\d+$/.test(s));
    const summaryRequest = publicApi.getStories({
      limit: 60, page: 1, followGroup: 'game', includeFacets: false, game: games
    }, signal).then(data => { if (!signal.aborted) setSummaryStories(data.data); });
    const statsRequest = publicApi.getStats(signal).then(data => { if (!signal.aborted) setStats(data); });
    try {
      await Promise.all([sourcesRequest, summaryRequest, statsRequest]);
    } catch {
      if (!signal.aborted) showToast('error', '部分运行概览暂时无法更新');
    }
  }, [sourceFilter, loadDashboard, showToast]);

  const loadPublicData = useCallback(async () => {
    await Promise.all([loadFeed(), loadOverview()]);
  }, [loadFeed, loadOverview]);

  // Reset page to 1 when filters change
  useEffect(() => {
    setPage(1);
  }, [sourceFilter, categoryGroup, category, filters.importance, filters.q]);

  useEffect(() => {
    void loadFeed();
    return () => activeFeed.current?.abort();
  }, [loadFeed]);

  useEffect(() => {
    void loadOverview();
    return () => activeOverview.current?.abort();
  }, [loadOverview]);

  // Auto-refresh every 5 minutes
  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void loadPublicData();
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadPublicData]);

  const currentFeed = feed?.query === query ? feed : null;
  const stories = currentFeed?.data?.data ?? EMPTY_STORIES;
  const games = useMemo(() => Object.keys(allFacets.byGame || {}).filter(g => g.trim()).sort(), [allFacets]);
  // /public/sources only returns enabled sources; quiet works remain selectable.
  const configuredGames = useMemo(() => loadedSources === null ? null
    : [...new Set(loadedSources.map(source => source.game.trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-CN')), [loadedSources]);
  const health = useMemo(() => summarizeHealth(sources), [sources]);
  const recentNotices = useMemo(() => stories.slice(0, 4), [stories]);

  return {
    stories,
    summaryStories,
    sources,
    stats,
    configuredGames,
    facets: currentFeed?.data?.facets ?? EMPTY_FACETS,
    allFacets,
    pagination: currentFeed?.data?.pagination ?? { page, limit: 20, total: 0, totalPages: 0 },
    loading: loadDashboard ? (currentFeed?.pending ?? true) : sourcesLoading,
    feedError: currentFeed?.error,
    autoRefresh,
    setAutoRefresh,
    sourceFilter,
    setSourceFilter: setSourceFilterAndScroll,
    categoryGroup,
    setCategoryGroup: setCategoryGroupAndScroll,
    category,
    setCategory: setCategoryAndScroll,
    filters,
    setFilters,
    setFiltersAndScroll,
    page,
    setPage: setPageAndScroll,
    loadPublicData,
    games,
    health,
    recentNotices
  } as const;
}
