"use client";

import { useState, useEffect, createContext, useContext } from "react";
import { useRouter, usePathname } from "next/navigation";
import io from "socket.io-client";
import { getApiUrl, isServerlessBackend, createMockSocket } from "../lib/apiConfig";
import { getSession, logout } from "../lib/auth";
import Sidebar from "./Sidebar";
import Header from "./Header";
import NotificationPopup from "./NotificationPopup";
import BetSlip from "./BetSlip";
import { isWithinTodayTomorrowOrLive } from "../lib/matchFormat";

// Create a context for dashboard state
export const DashboardContext = createContext();

// Custom hook to use the dashboard context
export const useDashboard = () => {
    const context = useContext(DashboardContext);
    if (!context) {
        return {
            currentView: 'home',
            selectedMatchId: null,
            betSelection: null,
            cricketMatches: [],
            walletBalance: 0,
            creditBalance: 0,
            currentMatchMatchedCount: 0,
            socket: null,
            fetchWallet: () => {},
            updateWalletBalance: () => {},
            setCurrentMatchMatchedCount: () => {},
            handleSelectMatch: () => {},
            handleSelectOutcome: () => {},
            clearBetSelection: () => {},
            goToHome: () => {}
        };
    }
    return context;
};

const getAuthToken = () => {
  if (typeof window !== 'undefined') {
    const session = localStorage.getItem('user_session');
    if (session) {
      try {
        return JSON.parse(session).token;
      } catch (e) {
        return null;
      }
    }
  }
  return null;
};

const normalizeMatchIdKey = (id) => String(id || '').trim().replace(/^id/i, '');

const isMatchCompletedOrEnded = (m) =>
  Boolean(m && (m.status === 'completed' || m.status === 'resulted' || m.winner || m.isCompleted));

const filterActiveMatches = (list) => {
  if (!Array.isArray(list)) return [];
  const now = new Date();
  const byId = new Map();
  for (const m of list) {
    if (!m || isMatchCompletedOrEnded(m) || !isWithinTodayTomorrowOrLive(m, now)) continue;
    const key = normalizeMatchIdKey(m.matchId || m.id);
    if (!key) continue;
    const existing = byId.get(key);
    if (!existing) {
      byId.set(key, m);
      continue;
    }
    const mLive = m.status === 'live' ? 1 : 0;
    const exLive = existing.status === 'live' ? 1 : 0;
    const mUpdated = Number(m.lastUpdated) || 0;
    const exUpdated = Number(existing.lastUpdated) || 0;
    if (mLive > exLive || (mLive === exLive && (mUpdated >= exUpdated || (!existing.backOddsA && m.backOddsA)))) {
      byId.set(key, {
        ...existing,
        ...m,
        score: { ...(existing.score || {}), ...(m.score || {}) }
      });
    }
  }
  return sortLiveFirst(Array.from(byId.values()));
};

const sortLiveFirst = (list) => {
  if (!Array.isArray(list)) return [];
  return [...list].sort((a, b) => {
    const liveA = a?.status === 'live' ? 1 : 0;
    const liveB = b?.status === 'live' ? 1 : 0;
    return liveB - liveA;
  });
};

const upsertLiveMatches = (prevList, liveList) => {
  const result = filterActiveMatches(prevList);
  for (const ld of liveList || []) {
    if (isMatchCompletedOrEnded(ld)) continue;
    const ldKey = normalizeMatchIdKey(ld?.matchId);
    if (!ldKey) continue;
    const idx = result.findIndex(m => normalizeMatchIdKey(m?.matchId) === ldKey);
    if (idx >= 0) {
      result[idx] = {
        ...result[idx],
        ...ld,
        score: { ...(result[idx].score || {}), ...(ld.score || {}) }
      };
    } else {
      result.unshift(ld);
    }
  }
  return filterActiveMatches(result);
};

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const filterValidResults = (list) => {
  if (!Array.isArray(list)) return [];
  const nowMs = Date.now();
  const dedup = new Map();
  for (const r of list) {
    if (!r || !r.matchId) continue;
    const completedAtMs = r.completedAt ? new Date(r.completedAt).getTime() : (r.lastUpdated ? new Date(r.lastUpdated).getTime() : nowMs);
    const expiresAtMs = r.expiresAt ? new Date(r.expiresAt).getTime() : (completedAtMs + ONE_DAY_MS);
    if (expiresAtMs <= nowMs) continue;
    const key = normalizeMatchIdKey(r.matchId);
    const entry = {
      ...r,
      status: 'completed',
      isCompleted: true,
      completedAt: new Date(completedAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const prev = dedup.get(key);
    if (!prev || new Date(entry.lastUpdated || 0) >= new Date(prev.lastUpdated || 0)) {
      dedup.set(key, entry);
    }
  }
  return Array.from(dedup.values()).sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));
};

const saveResultsCache = (list) => {
  try {
    const valid = filterValidResults(list);
    if (typeof window !== 'undefined') {
      if (valid.length > 0) {
        localStorage.setItem('bpx_cached_results', JSON.stringify(valid));
      } else {
        localStorage.removeItem('bpx_cached_results');
      }
    }
  } catch (_) {}
};

const saveMatchesCache = (list) => {
  try {
    const active = filterActiveMatches(list);
    if (typeof window !== 'undefined') {
      if (active.length > 0) {
        localStorage.setItem('bpx_cached_matches', JSON.stringify(active));
      } else {
        localStorage.removeItem('bpx_cached_matches');
      }
    }
  } catch (_) {}
};

export default function DashboardLayout({ children }) {
  const router = useRouter();
  const pathname = usePathname();

  const [isAuthorized, setIsAuthorized] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [currentView, setCurrentView] = useState("home");
  const [selectedMatchId, setSelectedMatchId] = useState(null);
  const [betSelection, setBetSelection] = useState(null);
  // Keep initial SSR state [] to prevent React hydration mismatch; hydrated synchronously in useEffect
  const [cricketMatches, setCricketMatches] = useState([]);
  const [completedResults, setCompletedResults] = useState([]);
  const [walletBalance, setWalletBalance] = useState(0);
  const [creditBalance, setCreditBalance] = useState(0);
  const [currentMatchMatchedCount, setCurrentMatchMatchedCount] = useState(0);
  const [socketInstance, setSocketInstance] = useState(null);
  const [notification, setNotification] = useState(null);


  // ── Auth Guard ──────────────────────────────────────────────────────────────
  useEffect(() => {
    const session = getSession();
    if (!session) {
      logout();
      return;
    }
    if (session?.role === "admin") {
      router.replace("/admin/dashboard");
      return;
    }
    setIsAuthorized(true);
  }, [router]);
  // ────────────────────────────────────────────────────────────────────────────

  const updateWalletBalance = (balance, credit) => {
    if (balance !== undefined && balance !== null && Number.isFinite(Number(balance))) {
      setWalletBalance(Number(balance));
    }
    if (credit !== undefined && credit !== null && Number.isFinite(Number(credit))) {
      setCreditBalance(Number(credit));
    }
  };

  const fetchWallet = async () => {
    const token = getAuthToken();
    if (!token) return;

    try {
      const res = await fetch(`${getApiUrl()}/api/user/wallet`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setWalletBalance(data.balance);
        setCreditBalance(data.credit);
      } else if (res.status === 401) {
        logout();
      }
    } catch (err) {
      console.error("Failed to fetch wallet:", err);
    }
  };

  useEffect(() => {
    // Immediate client hydration from cached catalog & 24h cached results
    try {
      const cached = localStorage.getItem('bpx_cached_matches');
      if (cached) {
        const parsed = filterActiveMatches(JSON.parse(cached));
        if (parsed.length > 0) {
          setCricketMatches(prev => (prev.length === 0 ? parsed : prev));
        } else {
          localStorage.removeItem('bpx_cached_matches');
        }
      }
      const cachedResults = localStorage.getItem('bpx_cached_results');
      if (cachedResults) {
        const validRes = filterValidResults(JSON.parse(cachedResults));
        if (validRes.length > 0) {
          setCompletedResults(prev => (prev.length === 0 ? validRes : prev));
        } else {
          localStorage.removeItem('bpx_cached_results');
        }
      }
    } catch (_) {}

    fetchWallet();

    // ─── Socket.IO connection configuration ──────────────────────────────────
    const apiUrl = getApiUrl();
    const isVercelBackend = isServerlessBackend();

    // On Vercel serverless backend, WebSockets & Socket.IO polling are not supported
    // (lambdas do not share memory for session IDs, causing 400 Bad Request errors).
    // In that environment, we run on deterministic REST sync & client animation.
    let socket;
    if (!isVercelBackend) {
      socket = io(apiUrl, {
        transports: ['polling', 'websocket'],
        reconnection: true,              // auto-reconnect on drop
        reconnectionAttempts: 10,
        reconnectionDelay: 1000,         // start retrying after 1 s
        reconnectionDelayMax: 5000,      // cap retry interval at 5 s
        randomizationFactor: 0.3,        // jitter to prevent thundering herd
        timeout: 10000,                  // 10 s connection timeout
        forceNew: false                  // reuse existing connection when possible
      });

      socket.on('connect', () => {
        console.log('[Socket] ✅ Connected. Transport:', socket.io.engine.transport.name);
        try {
          const s = JSON.parse(localStorage.getItem('user_session') || '{}');
          if (s?.username) {
            socket.emit('join_user', s.username);
          }
        } catch {}
      });

      socket.on('connect_error', (err) => {
        console.warn('[Socket] ⚠️ connect_error:', err.message);
      });

      socket.on('bet_notification', (data) => {
        setNotification(data);
        fetchWallet(); // Automatically update balance if payout happened
      });

      socket.on('bet_settled', (data) => {
        setNotification(data);
        fetchWallet();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('bet-placed'));
          window.dispatchEvent(new Event('wallet-updated'));
        }
      });

      socket.on('open_bet_matched', () => {
        fetchWallet();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('bet-placed'));
          window.dispatchEvent(new Event('wallet-updated'));
        }
      });

      socket.on('wallet_updated', (data) => {
        const session = JSON.parse(localStorage.getItem('user_session') || '{}');
        const sessionUsername = session.username?.toLowerCase();
        const eventUsername = data.userId?.toLowerCase();
        if (sessionUsername && eventUsername && sessionUsername === eventUsername) {
          setWalletBalance(data.balance);
          setCreditBalance(data.credit || 0);
        }
      });
    } else {
      // Safe no-op mock socket for Vercel Serverless environment
      socket = createMockSocket();
    }
    setSocketInstance(socket);

    socket.on('matches_updated', (data) => {
        const active = filterActiveMatches(data);
        saveMatchesCache(active);
        setCricketMatches(active);
    });

    const completedIdSet = new Set();

    const applyCompletedMatch = (data) => {
      if (!data?.matchId) return;
      const endedKey = normalizeMatchIdKey(data.matchId);
      if (endedKey) completedIdSet.add(endedKey);
      let existingRef = null;
      setCricketMatches(prev => {
        existingRef = (prev || []).find(m => normalizeMatchIdKey(m?.matchId) === endedKey) || null;
        const next = filterActiveMatches(
          (prev || []).filter(m => normalizeMatchIdKey(m?.matchId) !== endedKey)
        );
        saveMatchesCache(next);
        return next;
      });
      setCompletedResults(prev => {
        const merged = {
          ...(existingRef || {}),
          ...data,
          matchId: data.matchId,
          status: 'completed',
          isCompleted: true,
          winner: data.winner || existingRef?.winner || 'VOID',
          completedAt: data.completedAt || new Date().toISOString(),
          expiresAt: data.expiresAt || new Date(Date.now() + ONE_DAY_MS).toISOString(),
          score: { ...(existingRef?.score || {}), ...(data.score || {}), overs: 'Final', status: 'completed' },
          lastUpdated: new Date().toISOString(),
        };
        const nextRes = filterValidResults([merged, ...(prev || [])]);
        saveResultsCache(nextRes);
        return nextRes;
      });
    };

    socket.on('live_score_update', (data) => {
        if (data?.status === 'completed' || data?.status === 'resulted' || data?.winner) {
          applyCompletedMatch(data);
          return;
        }
        setCricketMatches(prev => filterActiveMatches(prev.map(m => {
            const mId = String(m.matchId || '').trim();
            const dId = String(data.matchId || '').trim();
            const matches = mId === dId || mId.replace(/^id/, '') === dId.replace(/^id/, '');

            if (matches) {
                const nextScore = {
                    ...m.score,
                    teamA_runs: data.teamA_runs ?? m.score?.teamA_runs,
                    teamB_runs: data.teamB_runs ?? m.score?.teamB_runs,
                    teamA_wickets: data.teamA_wickets ?? m.score?.teamA_wickets,
                    teamB_wickets: data.teamB_wickets ?? m.score?.teamB_wickets,
                    overs: data.overs ?? m.score?.overs,
                    wickets: data.wickets ?? m.score?.wickets,
                    target: data.target ?? m.score?.target,
                    runRate: data.runRate ?? m.score?.runRate,
                    reqRunRate: data.reqRunRate ?? m.score?.reqRunRate,
                    thisOver: data.thisOver ?? m.score?.thisOver,
                    prevOver: data.prevOver ?? m.score?.prevOver,
                    inningsStats: data.inningsStats ?? m.score?.inningsStats,
                    remRuns: data.remRuns ?? m.score?.remRuns,
                    remBalls: data.remBalls ?? m.score?.remBalls,
                    battingTeam: data.battingTeam ?? m.score?.battingTeam,
                    battingTeamName: data.battingTeamName ?? m.score?.battingTeamName,
                    bowlingTeamName: data.bowlingTeamName ?? m.score?.bowlingTeamName,
                    statusText: data.statusText ?? m.score?.statusText,
                    batsmen: data.batsmen ?? m.score?.batsmen,
                    bowler: data.bowler ?? m.score?.bowler,
                    lastBall: data.lastBall ?? m.score?.lastBall,
                    lastBallEvent: data.lastBallEvent ?? m.score?.lastBallEvent,
                    lastBallKey: data.lastBallKey ?? m.score?.lastBallKey,
                    lastBallSpeakText: data.lastBallSpeakText ?? m.score?.lastBallSpeakText,
                    periods: data.periods ?? m.score?.periods,
                    lastUpdated: new Date()
                };

                return {
                    ...m,
                    status: data.status || m.status,
                    winner: data.winner ?? m.winner,
                    tossWinner: data.tossWinner ?? m.tossWinner,
                    tossDecision: data.tossDecision ?? m.tossDecision,
                    score: nextScore
                };
            }
            return m;
        })));
    });

    socket.on('market_odds_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            const incomingId = String(data.matchId ?? data.matchIdNum ?? '').trim();
            const currentId = String(m.matchId || '').trim();
            const isMatch = currentId === incomingId || currentId.replace(/^id/, '') === incomingId.replace(/^id/, '');
            if (isMatch) {
                if (data.marketStatus && !data.runners) {
                    return { 
                        ...m, 
                        marketStatus: data.marketStatus,
                        bookmakerMarketStatus: data.bookmakerMarketStatus || data.marketStatus 
                    };
                }
                const runners = data.runners || [];
                const runnerA = runners[0];
                const runnerB = runners[1];
                const runnerDraw = runners[2];
                const bmRunners = data.bookmakerRunners || [];
                const bmRunnerA = bmRunners[0];
                const bmRunnerB = bmRunners[1];
                const bmRunnerDraw = bmRunners[2];

                return {
                    ...m,
                    marketStatus: 'OPEN',
                    backOddsA: runnerA?.back || m.backOddsA,
                    layOddsA: runnerA?.lay || m.layOddsA,
                    backOddsB: runnerB?.back || m.backOddsB,
                    layOddsB: runnerB?.lay || m.layOddsB,
                    backOddsDraw: runnerDraw?.back || m.backOddsDraw,
                    layOddsDraw: runnerDraw?.lay || m.layOddsDraw,
                    depthBackA: runnerA?.depthBack || m.depthBackA,
                    depthLayA: runnerA?.depthLay || m.depthLayA,
                    depthBackB: runnerB?.depthBack || m.depthBackB,
                    depthLayB: runnerB?.depthLay || m.depthLayB,
                    depthBackDraw: runnerDraw?.depthBack || m.depthBackDraw,
                    depthLayDraw: runnerDraw?.depthLay || m.depthLayDraw,
                    bookmakerBackA: bmRunnerA?.back ?? m.bookmakerBackA,
                    bookmakerLayA: bmRunnerA?.lay ?? m.bookmakerLayA,
                    bookmakerBackB: bmRunnerB?.back ?? m.bookmakerBackB,
                    bookmakerLayB: bmRunnerB?.lay ?? m.bookmakerLayB,
                    bookmakerBackDraw: bmRunnerDraw?.back ?? m.bookmakerBackDraw,
                    bookmakerLayDraw: bmRunnerDraw?.lay ?? m.bookmakerLayDraw,
                    bookmakerDepthBackA: bmRunnerA?.depthBack ?? m.bookmakerDepthBackA ?? '100',
                    bookmakerDepthLayA: bmRunnerA?.depthLay ?? m.bookmakerDepthLayA ?? '100',
                    bookmakerDepthBackB: bmRunnerB?.depthBack ?? m.bookmakerDepthBackB ?? '100',
                    bookmakerDepthLayB: bmRunnerB?.depthLay ?? m.bookmakerDepthLayB ?? '100',
                    bookmakerMarketStatus: data.bookmakerMarketStatus || m.bookmakerMarketStatus || 'OPEN',
                    lastUpdated: data.updatedAt || new Date()
                };
            }
            return m;
        }));
    });

    socket.on('bookmaker_odds_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            const incomingId = String(data.matchId ?? '').trim();
            const currentId = String(m.matchId || '').trim();
            const isMatch = currentId === incomingId || currentId.replace(/^id/, '') === incomingId.replace(/^id/, '');
            if (isMatch) {
                return {
                    ...m,
                    bookmakerBackA: data.bookmakerBackA ?? m.bookmakerBackA,
                    bookmakerLayA: data.bookmakerLayA ?? m.bookmakerLayA,
                    bookmakerBackB: data.bookmakerBackB ?? m.bookmakerBackB,
                    bookmakerLayB: data.bookmakerLayB ?? m.bookmakerLayB,
                    bookmakerDepthBackA: data.bookmakerDepthBackA ?? m.bookmakerDepthBackA ?? '100',
                    bookmakerDepthLayA: data.bookmakerDepthLayA ?? m.bookmakerDepthLayA ?? '100',
                    bookmakerDepthBackB: data.bookmakerDepthBackB ?? m.bookmakerDepthBackB ?? '100',
                    bookmakerDepthLayB: data.bookmakerDepthLayB ?? m.bookmakerDepthLayB ?? '100',
                    bookmakerMarketStatus: data.bookmakerMarketStatus ?? m.bookmakerMarketStatus ?? 'OPEN',
                    lastUpdated: data.updatedAt || new Date()
                };
            }
            return m;
        }));
    });

    socket.on('odds_updated', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId)) {
                if (data.marketStatus && !data.teamABack) {
                    return { ...m, marketStatus: data.marketStatus, bookmakerMarketStatus: data.bookmakerMarketStatus || data.marketStatus };
                }
                return {
                    ...m,
                    marketStatus: 'OPEN',
                    backOddsA: data.teamABack ?? m.backOddsA,
                    layOddsA: data.teamALay ?? m.layOddsA,
                    backOddsB: data.teamBBack ?? m.backOddsB,
                    layOddsB: data.teamBLay ?? m.layOddsB,
                    depthBackA: data.depthBackA ?? m.depthBackA,
                    depthLayA: data.depthLayA ?? m.depthLayA,
                    depthBackB: data.depthBackB ?? m.depthBackB,
                    depthLayB: data.depthLayB ?? m.depthLayB,
                    bookmakerBackA: data.bookmakerBackA ?? m.bookmakerBackA,
                    bookmakerLayA: data.bookmakerLayA ?? m.bookmakerLayA,
                    bookmakerBackB: data.bookmakerBackB ?? m.bookmakerBackB,
                    bookmakerLayB: data.bookmakerLayB ?? m.bookmakerLayB,
                    bookmakerMarketStatus: data.bookmakerMarketStatus || m.bookmakerMarketStatus || 'OPEN',
                    lastUpdated: data.updatedAt || new Date()
                };
            }
            return m;
        }));
    });

    socket.on('match_result', applyCompletedMatch);
    socket.on('match_settled', applyCompletedMatch);
    socket.on('match_updated', (data) => {
      if (data?.status === 'completed' || data?.status === 'resulted' || data?.winner) {
        applyCompletedMatch(data);
      }
    });

    const handleDashboardTossUpdate = (data) => {
        setCricketMatches(prev => prev.map(m => {
            const incomingId = String(data.matchId ?? '').trim().toLowerCase();
            const currId = String(m.matchId ?? '').trim().toLowerCase();
            const isMatch = currId === incomingId || currId.replace(/^id/, '') === incomingId.replace(/^id/, '');
            if (isMatch) {
                return {
                    ...m,
                    tossMarketStatus: data.tossMarketStatus !== undefined ? data.tossMarketStatus : m.tossMarketStatus,
                    tossWinner: data.tossWinner !== undefined ? data.tossWinner : m.tossWinner,
                    tossDecision: data.tossDecision !== undefined ? data.tossDecision : m.tossDecision,
                    tossSettled: data.tossSettled !== undefined ? data.tossSettled : m.tossSettled,
                    tossBackA: data.tossBackA !== undefined ? data.tossBackA : m.tossBackA,
                    tossLayA: data.tossLayA !== undefined ? data.tossLayA : m.tossLayA,
                    tossBackB: data.tossBackB !== undefined ? data.tossBackB : m.tossBackB,
                    tossLayB: data.tossLayB !== undefined ? data.tossLayB : m.tossLayB,
                    tossDepthBackA: data.tossDepthBackA !== undefined ? data.tossDepthBackA : m.tossDepthBackA,
                    tossDepthLayA: data.tossDepthLayA !== undefined ? data.tossDepthLayA : m.tossDepthLayA,
                    tossDepthBackB: data.tossDepthBackB !== undefined ? data.tossDepthBackB : m.tossDepthBackB,
                    tossDepthLayB: data.tossDepthLayB !== undefined ? data.tossDepthLayB : m.tossDepthLayB,
                    lastUpdated: data.updatedAt || new Date()
                };
            }
            return m;
        }));
    };

    socket.on('toss_odds_update', handleDashboardTossUpdate);
    socket.on('toss_settled', handleDashboardTossUpdate);

    // ─── Fancy 2 Market Live Updates ──────────────────────────────────────────
    socket.on('fancy_market_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId ?? '')) {
                return { ...m, fancyMarkets: data.fancyMarkets ?? m.fancyMarkets };
            }
            return m;
        }));
    });

    // ─── Figure Market Live Updates ────────────────────────────────────────────
    socket.on('figure_market_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId ?? '')) {
                return { ...m, figureMarkets: data.figureMarkets ?? m.figureMarkets };
            }
            return m;
        }));
    });

    // ─── Even/Odd Market Live Updates ──────────────────────────────────────────
    socket.on('even_odd_market_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId ?? '')) {
                return { ...m, evenOddMarkets: data.evenOddMarkets ?? m.evenOddMarkets };
            }
            return m;
        }));
    });

    // ─── Tied Match (Others) Market Live Updates ───────────────────────────────
    socket.on('tied_match_market_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId ?? '')) {
                return { ...m, tiedMatchMarket: data.tiedMatchMarket ?? m.tiedMatchMarket };
            }
            return m;
        }));
    });

    // ─── Betfair Fancy Market Live Updates ─────────────────────────────────────
    socket.on('betfair_fancy_market_update', (data) => {
        setCricketMatches(prev => prev.map(m => {
            if (String(m.matchId) === String(data.matchId ?? '')) {
                return { ...m, betfairFancyMarkets: data.betfairFancyMarkets ?? m.betfairFancyMarkets };
            }
            return m;
        }));
    });

    const fetchResults = async () => {
      try {
        const res = await fetch(`${getApiUrl()}/api/matches/results`);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            const valid = filterValidResults(data);
            completedIdSet.clear();
            valid.forEach(r => completedIdSet.add(normalizeMatchIdKey(r.matchId)));
            setCompletedResults(prev => {
              const merged = filterValidResults([...(valid || []), ...(prev || [])]);
              merged.forEach(r => completedIdSet.add(normalizeMatchIdKey(r.matchId)));
              saveResultsCache(merged);
              return merged;
            });

            // Also ensure completed matches are purged from active live/upcoming catalog
            if (completedIdSet.size > 0) {
              setCricketMatches(prev => {
                const cleaned = filterActiveMatches(
                  (prev || []).filter(m => !completedIdSet.has(normalizeMatchIdKey(m?.matchId)))
                );
                saveMatchesCache(cleaned);
                return cleaned;
              });
            }
          }
        }
      } catch (err) {
        // Gracefully silent on transient poll failure
      }
    };

    const fetchMatches = async () => {
      try {
        const res = await fetch(`${getApiUrl()}/api/matches`);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data)) {
            setCricketMatches(prev => {
              const activeData = filterActiveMatches(data).filter(
                m => !completedIdSet.has(normalizeMatchIdKey(m?.matchId))
              );
              const byId = new Map((prev || []).map(m => [normalizeMatchIdKey(m?.matchId), m]));
              const merged = activeData.map(d => {
                const old = byId.get(normalizeMatchIdKey(d?.matchId));
                if (old?.status === 'live' && d?.status === 'live') {
                  const oldTs = new Date(old.score?.lastUpdated || old.lastUpdated || 0).getTime();
                  const newTs = new Date(d.score?.lastUpdated || d.lastUpdated || 0).getTime();
                  if (oldTs > newTs) return { ...d, ...old, score: { ...(d.score || {}), ...(old.score || {}) } };
                }
                return d;
              });
              const finalSorted = filterActiveMatches(merged);
              saveMatchesCache(finalSorted);
              return finalSorted;
            });
          }
        }
      } catch (err) {
        // Gracefully silent on transient poll failure
      }
    };

    const fetchLiveScores = async () => {
      try {
        const res = await fetch(`${getApiUrl()}/api/matches/live`);
        if (res.ok) {
          const liveData = await res.json();
          if (Array.isArray(liveData)) {
            const activeLiveIds = new Set(liveData.map(ld => normalizeMatchIdKey(ld?.matchId)).filter(Boolean));
            setCricketMatches(prev => {
              // Remove any previously-live match that dropped out of /api/matches/live (likely settled/completed)
              const stillValidPrev = (prev || []).filter(m =>
                !completedIdSet.has(normalizeMatchIdKey(m?.matchId)) &&
                (m?.status !== 'live' || activeLiveIds.has(normalizeMatchIdKey(m?.matchId)))
              );
              const updated = upsertLiveMatches(stillValidPrev, liveData);
              saveMatchesCache(updated);
              return updated;
            });
          }
        }
      } catch (err) {
        // Gracefully silent on transient poll failure
      }
    };

    // Prioritize lightweight /live endpoint first, along with active catalog and 24h results cache
    fetchLiveScores();
    fetchMatches();
    fetchResults();
    const matchesRefetchInterval = setInterval(fetchMatches, 15000);
    const liveScoresInterval = setInterval(fetchLiveScores, 3000);
    const resultsRefetchInterval = setInterval(() => {
      fetchResults();
      setCompletedResults(prev => {
        const valid = filterValidResults(prev);
        saveResultsCache(valid);
        return valid;
      });
    }, 30000);
    const walletPollInterval = isVercelBackend ? setInterval(fetchWallet, 4000) : null;

    return () => {
      clearInterval(matchesRefetchInterval);
      clearInterval(liveScoresInterval);
      clearInterval(resultsRefetchInterval);
      if (walletPollInterval) clearInterval(walletPollInterval);
      if (socket && typeof socket.disconnect === 'function') {
        socket.disconnect();
      }
    };
  }, []);

  // ── Browser History Integration (Mobile Back / Forward Support) ────────────
  useEffect(() => {
    const handlePopState = () => {
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      const matchParam = url.searchParams.get("match");
      if (matchParam) {
        setSelectedMatchId(matchParam);
        setCurrentView("match");
      } else {
        setSelectedMatchId(null);
        setCurrentView("home");
      }
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // Restore match if URL already has ?match= on initial load or refresh
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (pathname === "/dashboard" || pathname === "/") {
      const url = new URL(window.location.href);
      const matchParam = url.searchParams.get("match");
      if (matchParam) {
        setSelectedMatchId(matchParam);
        setCurrentView("match");
      } else {
        setSelectedMatchId(null);
        setCurrentView("home");
      }
    } else {
      // Sub-pages like /dashboard/casino, /dashboard/teenpatti
      setSelectedMatchId(null);
      setCurrentView("home");
    }
  }, [pathname]);

  const handleSelectMatch = (matchId) => {
    setSelectedMatchId(matchId);
    setCurrentView("match");
    setIsSidebarOpen(false);
    
    // Push new history state so browser/mobile hardware back button returns to matches
    if (typeof window !== 'undefined') {
      const targetUrl = `/dashboard?match=${encodeURIComponent(matchId)}`;
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.get("match") !== String(matchId)) {
        window.history.pushState({ matchId: String(matchId) }, '', targetUrl);
      }
    }

    // If user is on a sub-page (like /dashboard/casino), go back to main dashboard
    if (pathname !== "/dashboard" && pathname !== "/") {
      router.push(`/dashboard?match=${encodeURIComponent(matchId)}`);
    }
  };

  const handleSelectOutcome = (runner, price, type, isLive, marketType = 'match_odds') => {
    const match = cricketMatches.find(m => m.matchId === selectedMatchId);
    setBetSelection({ 
      matchId: selectedMatchId,
      runner, 
      price, 
      type, 
      isLive, 
      marketType,
      matchName: match ? `${match.teamA} v ${match.teamB}` : "Match" 
    });
  };

  const clearBetSelection = () => setBetSelection(null);

  const goToHome = () => {
    setCurrentView("home");
    setSelectedMatchId(null);
    setIsSidebarOpen(false);

    // Sync browser URL back to /dashboard
    if (typeof window !== 'undefined') {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.searchParams.has("match")) {
        window.history.pushState({}, '', '/dashboard');
      }
    }

    // Ensure we are on the main dashboard
    if (pathname !== "/dashboard" && pathname !== "/") {
      router.push("/dashboard");
    }
  };

  // Show spinner while auth is being checked / redirecting
  if (!isAuthorized) {
    return (
      <div className="min-h-screen bg-[#eaedf1] flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-cyan-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const activeCricketMatch = cricketMatches.find(m => String(m.matchId) === String(selectedMatchId));
  const activeMatchTitle = activeCricketMatch 
    ? `${activeCricketMatch.teamA} v ${activeCricketMatch.teamB}` 
    : (selectedMatchId ? "Match Details" : null);

  return (
    <DashboardContext.Provider value={{ 
      currentView, 
      selectedMatchId, 
      betSelection, 
      cricketMatches,
      completedResults,
      walletBalance,
      creditBalance,
      currentMatchMatchedCount,
      socket: socketInstance,
      fetchWallet,
      updateWalletBalance,
      setCurrentMatchMatchedCount,
      handleSelectMatch, 
      handleSelectOutcome, 
      clearBetSelection,
      goToHome 
    }}>
      <div className="flex h-screen bg-[#eaedf1] overflow-hidden font-sans text-sm">
        {/* Sidebar overlay for mobile */}
        {isSidebarOpen && (
          <div 
            className="lg:hidden fixed inset-0 bg-black/50 z-40"
            onClick={() => setIsSidebarOpen(false)}
          />
        )}

        {/* Sidebar */}
        <Sidebar 
          isOpen={isSidebarOpen} 
          setIsOpen={setIsSidebarOpen} 
          onSelectMatch={handleSelectMatch}
        />
        
        {/* Main Content Area */}
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <Header 
            setIsSidebarOpen={setIsSidebarOpen} 
            onDashboardClick={goToHome}
            onBack={goToHome}
            currentView={currentView}
            selectedMatch={activeMatchTitle}
          />
          
          {/* Scrollable Core */}
          <main className="flex-1 overflow-y-auto w-full">
            {children}
          </main>
        </div>

        {/* Global Notification Layer */}
        <NotificationPopup 
          notification={notification} 
          onClose={() => setNotification(null)} 
        />

        {/* Global Mobile BetSlip Popup (Sticky at top) */}
        {betSelection && (
          <div className="lg:hidden fixed inset-x-0 top-0 z-[100] p-3 animate-in slide-in-from-top-full duration-300">
             <div className="absolute inset-x-0 h-screen bg-black/20 backdrop-blur-[2px] -z-10" onClick={clearBetSelection}></div>
             <BetSlip 
                selection={betSelection} 
                onClose={clearBetSelection} 
                type={betSelection.type} 
             />
          </div>
        )}
      </div>
    </DashboardContext.Provider>
  );
}

