import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { Info, Tv, Clock, Trophy, Users, ShieldCheck, ChevronDown, CheckCircle2, Lock, X, Volume2, VolumeX, ArrowLeft } from "lucide-react";
import { useDashboard } from "./DashboardLayout";
import { getApiUrl } from "../lib/apiConfig";
import { formatTossBannerText } from "../lib/tossFormat";
import { isTestMatchFormat, getDefaultTiedMatchMarket, deriveComplementaryBookmakerOdds } from "../lib/matchFormat";
import { unlockBallAudio, preloadCommentaryAudio, speakBallCommentary, resolveBallDisplay, getBallEventToneClass, consumeBallCommentaryEvent, resetMatchCommentaryState, parseOversToBalls } from "../lib/ballCommentary";
import BroadcastScorecard from "./BroadcastScorecard";

export default function MatchDetail({ matchId, onSelectOutcome }) {
  const { cricketMatches, socket, goToHome, setCurrentMatchMatchedCount } = useDashboard();
  const [exposureData, setExposureData] = useState(null);
  const [tossExposure, setTossExposure] = useState(null);
  const [userRole, setUserRole] = useState(null);
  const [flash, setFlash] = useState({});
  const [activeTab, setActiveTab] = useState("ALL"); // "ALL" or "Toss"
  const [bottomTab, setBottomTab] = useState("scorecard"); // "tv" or "scorecard"
  const [remainingTime, setRemainingTime] = useState("");
  const [keepDisplayOn, setKeepDisplayOn] = useState(false);

  // Score staleness tracker — seconds since last score update (displayed in live strip)
  const [scoreAgeSec, setScoreAgeSec] = useState(0);
  const [soundEnabled, setSoundEnabled] = useState(() => {
    if (typeof window === "undefined") return true;
    return localStorage.getItem("bpx_ball_voice_enabled") !== "false";
  });
  const [ballEventFlash, setBallEventFlash] = useState(false);
  const prevScoreSnapRef = useRef(null);
  const lastSpokenBallKeyRef = useRef(null);

  // Auto-remove settled toss market from UI (20 minutes after result declaration)
  const TOSS_HIDE_DELAY_MS = 20 * 60 * 1000; // 20 minutes
  const [tossAutoRemoved, setTossAutoRemoved] = useState(false);
  const [tossLiveNotification, setTossLiveNotification] = useState(null); // { winner, secondsLeft }
  const [tossHideCountdown, setTossHideCountdown] = useState(null); // minutes remaining until auto-hide
  const initialTossSettledRef = useRef(null);

  // Feature 1 & 2 State: Live Matched Bets & Dynamic Exposure
  const [betsData, setBetsData] = useState({
    matchedBets: [],
    openBets: [],
    exposure: {},
    userExposure: {},
    adminExposure: {},
    tossExposure: {},
    exposureByMarket: {}
  });
  const [sessionUsername, setSessionUsername] = useState("");
  const [isFullBetListOpen, setIsFullBetListOpen] = useState(false);
  const [betListFilter, setBetListFilter] = useState("");
  const [cancellingBetId, setCancellingBetId] = useState(null);

  const handleCancelOpenBet = async (betId) => {
    if (!betId || cancellingBetId) return;
    setCancellingBetId(betId);
    try {
      const raw = localStorage.getItem("user_session");
      const token = raw ? JSON.parse(raw).token : '';
      if (!token) return;
      const res = await fetch(`${getApiUrl()}/api/user/bets/${betId}/cancel`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      if (res.ok) {
        setBetsData(prev => ({
          ...prev,
          openBets: (prev.openBets || []).filter(b => (b.id || b._id) !== betId)
        }));
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('wallet-updated'));
          window.dispatchEvent(new Event('bet-placed'));
        }
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.error || "Failed to cancel open bet");
      }
    } catch (e) {
      alert("Connection error cancelling open bet");
    } finally {
      setCancellingBetId(null);
    }
  };

  useEffect(() => {
    const raw = localStorage.getItem("user_session");
    if (raw) {
      try {
        const session = JSON.parse(raw);
        setUserRole(session.role);
        setSessionUsername(session.username || "");
      } catch (e) { }
    }
  }, []);

  const isAdmin = ['superadmin', 'admin', 'master', 'supermaster'].includes(userRole);

  // Fetch real-time match bets & runner profit/loss exposure for all users (Features 1 & 2)
  const betsFetchingRef = useRef(false);
  const recentLocalBetIdsRef = useRef(new Set());
  const fetchBetsAndExposure = async () => {
    if (!matchId || betsFetchingRef.current) return;
    betsFetchingRef.current = true;
    try {
      const raw = localStorage.getItem("user_session");
      const parsed = raw ? JSON.parse(raw) : {};
      const token = parsed.token || '';
      if (!token) {
        setBetsData({
          matchedBets: [],
          openBets: [],
          exposure: {},
          userExposure: {},
          adminExposure: {},
          tossExposure: {},
          exposureByMarket: {}
        });
        return;
      }
      const res = await fetch(`${getApiUrl()}/api/matches/${matchId}/bets`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setBetsData(prev => ({
          ...data,
          openBets: [...(prev?.openBets || []).filter(b => b.isOptimistic), ...(data.openBets || [])],
          matchedBets: [...(prev?.matchedBets || []).filter(b => b.isOptimistic), ...(data.matchedBets || [])],
        }));
      }
    } catch (err) {
      // Gracefully silent on transient polling disconnects
    } finally {
      betsFetchingRef.current = false;
    }
  };

  useEffect(() => {
    if (typeof setCurrentMatchMatchedCount === 'function') {
      setCurrentMatchMatchedCount(Array.isArray(betsData?.matchedBets) ? betsData.matchedBets.length : 0);
    }
  }, [betsData?.matchedBets, matchId, setCurrentMatchMatchedCount]);

  useEffect(() => {
    fetchBetsAndExposure();
    const interval = setInterval(fetchBetsAndExposure, 4000);
    const isSameMatchId = (a, b) => {
      if (!a || !b) return false;
      const sa = String(a).trim().toLowerCase().replace(/^id/, '');
      const sb = String(b).trim().toLowerCase().replace(/^id/, '');
      return sa === sb;
    };
    const upsertBetItem = (list = [], item, replaceId = null) => {
      if (!item?.id) return list;
      const cleaned = replaceId ? list.filter(b => String(b.id || b._id) !== String(replaceId)) : list;
      const exists = cleaned.some(b => String(b.id || b._id) === String(item.id));
      if (exists) return cleaned.map(b => (String(b.id || b._id) === String(item.id) ? item : b));
      return [item, ...cleaned];
    };
    const handleRefresh = (e) => {
      const detail = e?.detail;
      if (detail?.rollbackOptimisticId) {
        const rid = String(detail.rollbackOptimisticId);
        setBetsData(prev => ({
          ...prev,
          openBets: (prev.openBets || []).filter(b => String(b.id || b._id) !== rid),
          matchedBets: (prev.matchedBets || []).filter(b => String(b.id || b._id) !== rid),
        }));
        return;
      }
      if (detail?.formattedBet && isSameMatchId(detail.matchId, matchId)) {
        const item = detail.formattedBet;
        const replaceId = detail.replaceOptimisticId || null;
        if (!detail.isOptimistic && item.id) {
          recentLocalBetIdsRef.current.add(String(item.id));
          setTimeout(() => recentLocalBetIdsRef.current.delete(String(item.id)), 8000);
        }
        const isOpen = detail.isOpenBet || ['open', 'unmatched', 'pending'].includes(String(item.status || '').toLowerCase());
        setBetsData(prev => ({
          ...prev,
          openBets: isOpen
            ? upsertBetItem(prev.openBets, item, replaceId)
            : (replaceId ? (prev.openBets || []).filter(b => String(b.id || b._id) !== String(replaceId)) : prev.openBets),
          matchedBets: !isOpen
            ? upsertBetItem(prev.matchedBets, item, replaceId)
            : (replaceId ? (prev.matchedBets || []).filter(b => String(b.id || b._id) !== String(replaceId)) : prev.matchedBets),
          ...(!isAdmin && detail.exposure ? {
            exposure: detail.exposure,
            userExposure: detail.userExposure || detail.exposure,
            tossExposure: detail.tossExposure || prev.tossExposure,
            exposureByMarket: detail.exposureByMarket || prev.exposureByMarket,
          } : {}),
        }));
        if (isAdmin && !detail.isOptimistic) {
          fetchBetsAndExposure();
        }
        return;
      }
      fetchBetsAndExposure();
    };

    window.addEventListener('bet-placed', handleRefresh);

    return () => {
      clearInterval(interval);
      window.removeEventListener('bet-placed', handleRefresh);
    };
  }, [matchId, isAdmin]);

  // Admin exposure fallback
  useEffect(() => {
    const fetchAdminExposure = async () => {
      if (!isAdmin || !matchId) return;

      const raw = localStorage.getItem("user_session");
      if (!raw) return;
      const token = JSON.parse(raw).token;

      try {
        const [matchRes, tossRes] = await Promise.all([
          fetch(`${getApiUrl()}/api/admin/match-exposure/${matchId}`, {
            headers: { 'Authorization': `Bearer ${token}` }
          }),
          fetch(`${getApiUrl()}/api/admin/toss-exposure/${matchId}`, {
            headers: { 'Authorization': `Bearer ${token}` }
          })
        ]);

        if (matchRes.ok) {
          const data = await matchRes.json();
          setExposureData(data);
        }
        if (tossRes.ok) {
          const tossData = await tossRes.json();
          setTossExposure(tossData.exposure);
        }
      } catch (err) {
        console.error("Failed to fetch admin exposure:", err);
      }
    };

    fetchAdminExposure();
    const interval = setInterval(fetchAdminExposure, 10000);
    return () => clearInterval(interval);
  }, [matchId, isAdmin]);

  // Helper to retrieve exposure strictly isolated per market (Match Odds vs Bookmaker vs Toss)
  const getRunnerExposure = (runnerName, marketType = null) => {
    if (!runnerName) return 0;
    const norm = runnerName.trim().toLowerCase();
    const resolvedType = marketType || (
      norm.includes('to win the toss')
        ? 'toss'
        : norm.endsWith('_bm')
          ? 'bookmaker'
          : norm.startsWith('tied_')
            ? 'tied_match'
            : null
    );

    const matchKeyForMarket = (kNorm) => {
      if (resolvedType === 'toss') {
        return kNorm === norm && kNorm.includes('to win the toss');
      }
      if (resolvedType === 'bookmaker') {
        return kNorm === norm && kNorm.endsWith('_bm');
      }
      if (resolvedType === 'match_odds') {
        if (kNorm.includes('to win the toss') || kNorm.endsWith('_bm') || kNorm.startsWith('tied_') || kNorm.startsWith('digit_')) {
          return false;
        }
        return kNorm === norm;
      }
      return kNorm === norm;
    };

    const readFromMap = (src) => {
      if (!src || typeof src !== 'object') return undefined;
      if (Object.prototype.hasOwnProperty.call(src, runnerName) && src[runnerName] !== undefined && src[runnerName] !== null) {
        const kNorm = runnerName.trim().toLowerCase();
        if (matchKeyForMarket(kNorm)) return src[runnerName];
      }
      for (const [k, v] of Object.entries(src)) {
        if (v === undefined || v === null) continue;
        const kNorm = k.trim().toLowerCase();
        if (matchKeyForMarket(kNorm)) return v;
      }
      return undefined;
    };

    // 1. Prefer isolated market exposure map returned by /api/matches/:id/bets
    if (resolvedType && betsData?.exposureByMarket?.[resolvedType]) {
      const marketVal = readFromMap(betsData.exposureByMarket[resolvedType]);
      if (marketVal !== undefined) return marketVal;
      return 0;
    }

    // 2. Legacy / fallback sources (strictly respecting exact market keys, never stripping "To Win The Toss")
    if (resolvedType === 'toss') {
      const tossSources = isAdmin
        ? [betsData?.tossExposure, tossExposure, betsData?.adminExposure, betsData?.exposure, exposureData?.exposure]
        : [betsData?.tossExposure, betsData?.userExposure, betsData?.exposure];
      for (const src of tossSources) {
        const val = readFromMap(src);
        if (val !== undefined) return val;
      }
      return 0;
    }

    const sources = isAdmin
      ? [betsData?.adminExposure, betsData?.exposure, exposureData?.exposure]
      : [betsData?.userExposure, betsData?.exposure];
    for (const src of sources) {
      const val = readFromMap(src);
      if (val !== undefined) return val;
    }

    return 0;
  };

  // Helper to render formatted green/red Profit/Loss under team name (Feature 1, Image 1)
  const renderRunnerExposure = (runnerName, marketType = null) => {
    const exp = getRunnerExposure(runnerName, marketType);
    if (exp === 0 || exp === undefined || isNaN(exp)) return null;

    const isNegative = exp < 0;
    const formatted = Math.abs(Math.round(exp)).toLocaleString();

    return (
      <div className={`text-[12px] font-black mt-0.5 tracking-tight ${isNegative ? 'text-[#dc2626]' : 'text-[#009866]'}`}>
        {isNegative ? `-${formatted}` : formatted}
      </div>
    );
  };

  // Helper to render formatted Fancy market Profit/Loss exposure
  const renderFancyExposure = (marketName) => {
    if (!marketName) return null;
    const norm = marketName.trim().toLowerCase();

    // Check if there's dual yes/no exposure (live match)
    const getExposureVal = (subKey) => {
      const target = `${norm}_${subKey}`;
      const sources = [betsData?.exposure, betsData?.userExposure, exposureData?.exposure];
      for (const src of sources) {
        if (!src) continue;
        for (const [k, v] of Object.entries(src)) {
          if (k.trim().toLowerCase() === target && v !== 0 && !isNaN(v)) return v;
        }
      }
      return undefined;
    };

    const yesVal = getExposureVal('yes');
    const noVal = getExposureVal('no');

    if (yesVal !== undefined && noVal !== undefined && (yesVal !== 0 || noVal !== 0)) {
      return (
        <div className="flex flex-col">
          <div className="text-[12px] font-black mt-0.5 flex items-center gap-1.5">
            <span className={yesVal >= 0 ? "text-[#009866]" : "text-[#dc2626]"}>
              {yesVal >= 0 ? Math.round(yesVal).toLocaleString() : `-${Math.abs(Math.round(yesVal)).toLocaleString()}`}
            </span>
            <span className="text-gray-400">/</span>
            <span className={noVal >= 0 ? "text-[#009866]" : "text-[#dc2626]"}>
              {noVal >= 0 ? Math.round(noVal).toLocaleString() : `-${Math.abs(Math.round(noVal)).toLocaleString()}`}
            </span>
          </div>
          <span className="text-[10px] font-bold text-blue-600 hover:underline cursor-pointer mt-0.5">Full Book</span>
        </div>
      );
    }

    // Check single exposure (e.g. non-live advance stake exposure)
    const singleExp = getRunnerExposure(marketName);
    if (singleExp !== 0 && singleExp !== null && singleExp !== undefined) {
      const isNeg = singleExp < 0;
      return (
        <div className="flex flex-col">
          <div className={`text-[12px] font-black mt-0.5 ${isNeg ? "text-[#dc2626]" : "text-[#009866]"}`}>
            {isNeg ? `-${Math.abs(Math.round(singleExp)).toLocaleString()}` : Math.round(singleExp).toLocaleString()}
          </div>
          <span className="text-[10px] font-bold text-blue-600 hover:underline cursor-pointer mt-0.5">Full Book</span>
        </div>
      );
    }

    // No real bet placed on this fancy market -> Render nothing (never show dummy amounts)
    return null;
  };

  // Helper to render formatted Figure market Profit/Loss exposure on each digit
  const renderDigitExposure = (marketName, digit) => {
    const keys = [
      `${marketName} - Digit ${digit}`,
      `${marketName}_${digit}`,
      `digit_${digit}`
    ];
    let exp = 0;
    for (const k of keys) {
      const val = getRunnerExposure(k);
      if (val !== 0 && val !== undefined && !isNaN(val)) {
        exp = val;
        break;
      }
    }
    if (exp === 0 || exp === undefined || isNaN(exp)) return null;
    const isNegative = exp < 0;
    const formatted = Math.abs(Math.round(exp)).toLocaleString();
    return (
      <div className={`text-[10px] font-black py-0.5 border-t border-gray-200 text-center leading-none tracking-tight ${isNegative ? 'text-[#dc2626] bg-[#fbe2e8]/40' : 'text-[#009866] bg-[#dcecfd]/40'}`}>
        {isNegative ? `-${formatted}` : `+${formatted}`}
      </div>
    );
  };

  const [fetchedMatch, setFetchedMatch] = useState(null);
  const lastSocketOddsAtRef = useRef(0);
  const lastSocketOddsServerTsRef = useRef(0);
  const lastSocketScoreAtRef = useRef(0);

  useEffect(() => {
    if (!matchId) return;
    let isMounted = true;
    const loadMatch = async () => {
      const requestStartedAt = Date.now();
      try {
        const res = await fetch(`${getApiUrl()}/api/matches/${matchId}`);
        if (res.ok && isMounted) {
          const data = await res.json();
          setFetchedMatch(prev => {
            const restUpdatedMs = data.lastUpdated ? new Date(data.lastUpdated).getTime() : 0;
            const prevUpdatedMs = Math.max(
              lastSocketOddsServerTsRef.current || 0,
              prev?.lastUpdated ? new Date(prev.lastUpdated).getTime() : 0
            );
            const socketOddsNewer = prev && (
              lastSocketOddsAtRef.current > requestStartedAt ||
              (prevUpdatedMs > 0 && restUpdatedMs > 0 && restUpdatedMs < prevUpdatedMs)
            );
            const socketScoreNewer = prev && lastSocketScoreAtRef.current > requestStartedAt;
            const scoreTuple = (s) => {
              if (!s) return [1, 0, 0, 0];
              const inn = Number(s.innings) || 1;
              const balls = parseOversToBalls(s.overs);
              const isB = s.battingTeam === "teamB" || (Number(s.target) > 0 && !s.battingTeam);
              const rStr = isB ? s.teamB_runs : s.teamA_runs;
              const r = parseInt(String(rStr || "0").split(/[\/&]/).pop().trim(), 10) || 0;
              const w = Number(isB ? (s.teamB_wickets ?? s.wickets ?? 0) : (s.teamA_wickets ?? s.wickets ?? 0)) || 0;
              return [inn, balls, r, w];
            };
            const [pInn, pBalls, pR, pW] = scoreTuple(prev?.score);
            const [nInn, nBalls, nR, nW] = scoreTuple(data?.score);
            const prevScoreAhead = Boolean(
              prev?.score && (
                pInn > nInn ||
                (pInn === nInn && (pBalls > nBalls || pR > nR || pW > nW)) ||
                (pInn === nInn && pBalls === nBalls && pR === nR && pW === nW && Array.isArray(prev.score.thisOver) && prev.score.thisOver.length > (Array.isArray(data?.score?.thisOver) ? data.score.thisOver.length : 0))
              )
            );
            return {
              ...(prev || {}),
              ...data,
              backOddsA: socketOddsNewer ? (prev?.backOddsA ?? data.backOddsA) : (data.backOddsA ?? prev?.backOddsA),
              layOddsA: socketOddsNewer ? (prev?.layOddsA ?? data.layOddsA) : (data.layOddsA ?? prev?.layOddsA),
              backOddsB: socketOddsNewer ? (prev?.backOddsB ?? data.backOddsB) : (data.backOddsB ?? prev?.backOddsB),
              layOddsB: socketOddsNewer ? (prev?.layOddsB ?? data.layOddsB) : (data.layOddsB ?? prev?.layOddsB),
              backOddsDraw: socketOddsNewer ? (prev?.backOddsDraw ?? data.backOddsDraw) : (data.backOddsDraw ?? prev?.backOddsDraw),
              layOddsDraw: socketOddsNewer ? (prev?.layOddsDraw ?? data.layOddsDraw) : (data.layOddsDraw ?? prev?.layOddsDraw),
              depthBackA: socketOddsNewer ? (prev?.depthBackA ?? data.depthBackA) : (data.depthBackA ?? prev?.depthBackA),
              depthLayA: socketOddsNewer ? (prev?.depthLayA ?? data.depthLayA) : (data.depthLayA ?? prev?.depthLayA),
              depthBackB: socketOddsNewer ? (prev?.depthBackB ?? data.depthBackB) : (data.depthBackB ?? prev?.depthBackB),
              depthLayB: socketOddsNewer ? (prev?.depthLayB ?? data.depthLayB) : (data.depthLayB ?? prev?.depthLayB),
              matchOddsDepth: socketOddsNewer ? (prev?.matchOddsDepth ?? data.matchOddsDepth) : (data.matchOddsDepth ?? prev?.matchOddsDepth),
              bookmakerBackA: socketOddsNewer ? (prev?.bookmakerBackA ?? data.bookmakerBackA) : (data.bookmakerBackA ?? prev?.bookmakerBackA),
              bookmakerLayA: socketOddsNewer ? (prev?.bookmakerLayA ?? data.bookmakerLayA) : (data.bookmakerLayA ?? prev?.bookmakerLayA),
              bookmakerBackB: socketOddsNewer ? (prev?.bookmakerBackB ?? data.bookmakerBackB) : (data.bookmakerBackB ?? prev?.bookmakerBackB),
              bookmakerLayB: socketOddsNewer ? (prev?.bookmakerLayB ?? data.bookmakerLayB) : (data.bookmakerLayB ?? prev?.bookmakerLayB),
              bookmakerBackDraw: socketOddsNewer ? (prev?.bookmakerBackDraw ?? data.bookmakerBackDraw) : (data.bookmakerBackDraw ?? prev?.bookmakerBackDraw),
              bookmakerLayDraw: socketOddsNewer ? (prev?.bookmakerLayDraw ?? data.bookmakerLayDraw) : (data.bookmakerLayDraw ?? prev?.bookmakerLayDraw),
              lastUpdated: socketOddsNewer ? (prev?.lastUpdated || data.lastUpdated) : (data.lastUpdated || prev?.lastUpdated),
              score: (socketScoreNewer || prevScoreAhead)
                ? { ...(data.score || {}), ...(prev?.score || {}) }
                : { ...(prev?.score || {}), ...(data.score || {}) },
            };
          });
        }
      } catch (err) { }
    };
    loadMatch();
    const interval = setInterval(loadMatch, 3000);
    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, [matchId]);

  // Real-time WebSocket listeners for instant live market updates (Fancy, Figure, Even-Odd, Tied Match, Live Score)
  useEffect(() => {
    if (!socket || !matchId) return;

    // ⚡ Scalable Room Subscription (Channel Partitioning)
    if (typeof socket.emit === 'function') {
      socket.emit('join_match', matchId);
      socket.emit('join_match', String(matchId).toLowerCase());
    }

    const isSameMatch = (incomingId, currentId) => {
      if (!incomingId || !currentId) return false;
      const a = String(incomingId).trim().toLowerCase();
      const b = String(currentId).trim().toLowerCase();
      return a === b || a.replace(/^id/, '') === b.replace(/^id/, '');
    };

    const handleFancyUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          fancyMarkets: data.fancyMarkets
        }));
      }
    };

    const handleFigureUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          figureMarkets: data.figureMarkets
        }));
      }
    };

    const handleEvenOddUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          evenOddMarkets: data.evenOddMarkets
        }));
      }
    };

    const handleTiedMatchUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          tiedMatchMarket: data.tiedMatchMarket
        }));
      }
    };

    const handleBetfairFancyUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          betfairFancyMarkets: data.betfairFancyMarkets
        }));
      }
    };

    const handleLiveScore = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        lastSocketScoreAtRef.current = Date.now();
        const isDone = data.status === 'completed' || data.status === 'resulted' || Boolean(data.winner);
        const explicitlyReopened = data.status === 'live' && !data.winner;
        setFetchedMatch(prev => ({
          ...(prev || {}),
          status: data.status || prev?.status || 'live',
          winner: explicitlyReopened ? null : (data.winner ?? prev?.winner),
          isCompleted: explicitlyReopened ? false : (isDone || Boolean(prev?.isCompleted)),
          marketStatus: explicitlyReopened && prev?.marketStatus === 'CLOSED' ? 'OPEN' : prev?.marketStatus,
          bookmakerMarketStatus: explicitlyReopened && prev?.bookmakerMarketStatus === 'CLOSED' ? 'OPEN' : prev?.bookmakerMarketStatus,
          tossWinner: data.tossWinner ?? prev?.tossWinner,
          tossDecision: data.tossDecision ?? prev?.tossDecision,
          score: {
            ...(prev?.score || {}),
            teamA_runs: data.teamA_runs ?? prev?.score?.teamA_runs,
            teamB_runs: data.teamB_runs ?? prev?.score?.teamB_runs,
            teamA_wickets: data.teamA_wickets ?? prev?.score?.teamA_wickets,
            teamB_wickets: data.teamB_wickets ?? prev?.score?.teamB_wickets,
            overs: data.overs ?? prev?.score?.overs,
            wickets: data.wickets ?? prev?.score?.wickets,
            target: data.target ?? prev?.score?.target,
            runRate: data.runRate ?? prev?.score?.runRate,
            reqRunRate: data.reqRunRate ?? prev?.score?.reqRunRate,
            thisOver: data.thisOver ?? prev?.score?.thisOver,
            prevOver: data.prevOver ?? prev?.score?.prevOver,
            inningsStats: data.inningsStats ?? prev?.score?.inningsStats,
            innings: data.innings ?? prev?.score?.innings,
            remRuns: data.remRuns ?? prev?.score?.remRuns,
            remBalls: data.remBalls ?? prev?.score?.remBalls,
            battingTeam: data.battingTeam ?? prev?.score?.battingTeam,
            battingTeamName: data.battingTeamName ?? prev?.score?.battingTeamName,
            bowlingTeamName: data.bowlingTeamName ?? prev?.score?.bowlingTeamName,
            statusText: data.statusText ?? prev?.score?.statusText,
            batsmen: data.batsmen ?? prev?.score?.batsmen,
            bowler: data.bowler ?? prev?.score?.bowler,
            lastBall: data.lastBall ?? prev?.score?.lastBall,
            lastBallEvent: data.lastBallEvent ?? prev?.score?.lastBallEvent,
            lastBallKey: data.lastBallKey ?? prev?.score?.lastBallKey,
            lastBallSpeakText: data.lastBallSpeakText ?? prev?.score?.lastBallSpeakText,
            lastBallAudioClip: data.lastBallAudioClip ?? prev?.score?.lastBallAudioClip,
            periods: data.periods ?? prev?.score?.periods,
            lastUpdated: new Date()
          }
        }));
      }
    };

    const handleBallEventUpdate = (data) => {
      if (!isSameMatch(data?.matchId, matchId) && !isSameMatch(data?.altMatchId, matchId)) return;
      if (data.event === 'BALL CHALOO!!') {
        setFetchedMatch((prev) => {
          if (!prev || prev.status === 'completed' || prev.winner) return prev;
          return {
            ...prev,
            bookmakerMarketStatus: 'SUSPENDED',
            score: {
              ...(prev.score || {}),
              overs: data.overs ?? prev.score?.overs,
              innings: data.innings ?? prev.score?.innings,
              lastUpdated: new Date(),
            },
          };
        });
        return;
      }
      setFetchedMatch((prev) => {
        if (!prev) return prev;
        const pScore = prev.score || {};
        const pInn = Number(pScore.innings) || 1;
        const dInn = Number(data.innings) || pInn;
        if (dInn < pInn) return prev;
        if (dInn === pInn && data.overs && pScore.overs && parseOversToBalls(data.overs) < parseOversToBalls(pScore.overs)) {
          return prev;
        }
        return {
          ...prev,
          score: {
            ...pScore,
            teamA_runs: data.teamA_runs ?? pScore.teamA_runs,
            teamB_runs: data.teamB_runs ?? pScore.teamB_runs,
            teamA_wickets: data.teamA_wickets ?? pScore.teamA_wickets,
            teamB_wickets: data.teamB_wickets ?? pScore.teamB_wickets,
            overs: data.overs ?? pScore.overs,
            wickets: data.wickets ?? pScore.wickets,
            thisOver: Array.isArray(data.thisOver) && data.thisOver.length > 0 ? data.thisOver : pScore.thisOver,
            lastBall: data.lastBall ?? pScore.lastBall,
            lastBallEvent: data.event ?? pScore.lastBallEvent,
            lastBallKey: data.ballKey ?? pScore.lastBallKey,
            lastBallSpeakText: data.speakText ?? pScore.lastBallSpeakText,
            lastBallAudioClip: data.audioClip ?? pScore.lastBallAudioClip,
            innings: data.innings ?? pScore.innings,
            lastUpdated: new Date(),
          },
        };
      });
    };

    const handleMatchUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => {
          const isNowCompleted = data.status === 'completed' || Boolean(data.winner);
          const incomingTs = data.lastUpdated ? new Date(data.lastUpdated).getTime() : 0;
          const prevTs = Math.max(
            lastSocketOddsServerTsRef.current || 0,
            prev?.lastUpdated ? new Date(prev.lastUpdated).getTime() : 0
          );
          const keepLiveOdds = !isNowCompleted && prev && (
            data.backOddsA == null ||
            (prevTs > 0 && (incomingTs === 0 || incomingTs < prevTs))
          );
          return {
            ...(prev || {}),
            ...data,
            ...(keepLiveOdds ? {
              backOddsA: prev.backOddsA,
              layOddsA: prev.layOddsA,
              backOddsB: prev.backOddsB,
              layOddsB: prev.layOddsB,
              backOddsDraw: prev.backOddsDraw,
              layOddsDraw: prev.layOddsDraw,
              matchOddsDepth: prev.matchOddsDepth,
              bookmakerBackA: prev.bookmakerBackA,
              bookmakerLayA: prev.bookmakerLayA,
              bookmakerBackB: prev.bookmakerBackB,
              bookmakerLayB: prev.bookmakerLayB,
              bookmakerBackDraw: prev.bookmakerBackDraw,
              bookmakerLayDraw: prev.bookmakerLayDraw,
              lastUpdated: prev.lastUpdated,
            } : {}),
            status: data.status,
            winner: data.winner,
            isCompleted: isNowCompleted
          };
        });
        fetchBetsAndExposure();
      }
    };

    const handleMatchSettled = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        setFetchedMatch(prev => ({
          ...(prev || {}),
          status: 'completed',
          winner: data.winner,
          isCompleted: true
        }));
        fetchBetsAndExposure();
      }
    };

    const handleTossUpdate = (data) => {
      if (isSameMatch(data.matchId, matchId)) {
        const declaredWinner = data.tossWinner;
        const isSettledNow = Boolean(data.tossSettled || declaredWinner);

        // If toss was not settled when user first opened the page, but is declared right now live:
        if (isSettledNow && !initialTossSettledRef.current && !tossAutoRemoved) {
          setTossLiveNotification({ winner: declaredWinner || 'Winner', secondsLeft: 4 });
        }

        setFetchedMatch(prev => ({
          ...(prev || {}),
          tossMarketStatus: data.tossMarketStatus !== undefined ? data.tossMarketStatus : prev?.tossMarketStatus,
          tossWinner: data.tossWinner !== undefined ? data.tossWinner : prev?.tossWinner,
          tossDecision: data.tossDecision !== undefined ? data.tossDecision : prev?.tossDecision,
          tossSettled: data.tossSettled !== undefined ? data.tossSettled : prev?.tossSettled,
          tossSettledAt: data.tossSettledAt !== undefined ? data.tossSettledAt : (data.tossSettled ? new Date().toISOString() : prev?.tossSettledAt),
          tossBackA: data.tossBackA !== undefined ? data.tossBackA : prev?.tossBackA,
          tossLayA: data.tossLayA !== undefined ? data.tossLayA : prev?.tossLayA,
          tossBackB: data.tossBackB !== undefined ? data.tossBackB : prev?.tossBackB,
          tossLayB: data.tossLayB !== undefined ? data.tossLayB : prev?.tossLayB,
          tossDepthBackA: data.tossDepthBackA !== undefined ? data.tossDepthBackA : prev?.tossDepthBackA,
          tossDepthLayA: data.tossDepthLayA !== undefined ? data.tossDepthLayA : prev?.tossDepthLayA,
          tossDepthBackB: data.tossDepthBackB !== undefined ? data.tossDepthBackB : prev?.tossDepthBackB,
          tossDepthLayB: data.tossDepthLayB !== undefined ? data.tossDepthLayB : prev?.tossDepthLayB,
        }));
        if (data.tossWinner || data.tossSettled || data.tossMarketStatus === 'CLOSED') {
          fetchBetsAndExposure();
        }
      }
    };

    const handleMarketOddsUpdate = (data) => {
      const incomingId = data.matchId ?? data.matchIdNum;
      if (isSameMatch(incomingId, matchId)) {
        const serverTs = data.updatedAt ? new Date(data.updatedAt).getTime() : 0;
        if (serverTs > 0 && lastSocketOddsServerTsRef.current > 0 && serverTs < lastSocketOddsServerTsRef.current) {
          return;
        }
        if (serverTs > 0) {
          lastSocketOddsServerTsRef.current = serverTs;
        }
        lastSocketOddsAtRef.current = Date.now();
        if (data.marketStatus && !data.runners) {
          setFetchedMatch(prev => ({
            ...(prev || {}),
            marketStatus: data.marketStatus,
            bookmakerMarketStatus: data.bookmakerMarketStatus || data.marketStatus
          }));
          return;
        }
        const runners = data.runners || [];
        const runnerA = runners[0];
        const runnerB = runners[1];
        const runnerDraw = runners[2];
        const bmRunners = data.bookmakerRunners || [];
        const bmRunnerA = bmRunners[0];
        const bmRunnerB = bmRunners[1];
        const bmRunnerDraw = bmRunners[2];

        setFetchedMatch(prev => ({
          ...(prev || {}),
          marketStatus: data.marketStatus || 'OPEN',
          backOddsA: runnerA?.back !== undefined ? runnerA.back : prev?.backOddsA,
          layOddsA: runnerA?.lay !== undefined ? runnerA.lay : prev?.layOddsA,
          backOddsB: runnerB?.back !== undefined ? runnerB.back : prev?.backOddsB,
          layOddsB: runnerB?.lay !== undefined ? runnerB.lay : prev?.layOddsB,
          backOddsDraw: runnerDraw?.back !== undefined ? runnerDraw.back : prev?.backOddsDraw,
          layOddsDraw: runnerDraw?.lay !== undefined ? runnerDraw.lay : prev?.layOddsDraw,
          depthBackA: runnerA?.depthBack || prev?.depthBackA,
          depthLayA: runnerA?.depthLay || prev?.depthLayA,
          depthBackB: runnerB?.depthBack || prev?.depthBackB,
          depthLayB: runnerB?.depthLay || prev?.depthLayB,
          depthBackDraw: runnerDraw?.depthBack || prev?.depthBackDraw,
          depthLayDraw: runnerDraw?.depthLay || prev?.depthLayDraw,
          matchOddsDepth: data.matchOddsDepth || prev?.matchOddsDepth,
          bookmakerBackA: bmRunnerA?.back !== undefined ? bmRunnerA.back : prev?.bookmakerBackA,
          bookmakerLayA: bmRunnerA?.lay !== undefined ? bmRunnerA.lay : prev?.bookmakerLayA,
          bookmakerBackB: bmRunnerB?.back !== undefined ? bmRunnerB.back : prev?.bookmakerBackB,
          bookmakerLayB: bmRunnerB?.lay !== undefined ? bmRunnerB.lay : prev?.bookmakerLayB,
          bookmakerBackDraw: bmRunnerDraw?.back !== undefined ? bmRunnerDraw.back : prev?.bookmakerBackDraw,
          bookmakerLayDraw: bmRunnerDraw?.lay !== undefined ? bmRunnerDraw.lay : prev?.bookmakerLayDraw,
          bookmakerDepthBackA: bmRunnerA?.depthBack || prev?.bookmakerDepthBackA || '100',
          bookmakerDepthLayA: bmRunnerA?.depthLay || prev?.bookmakerDepthLayA || '100',
          bookmakerDepthBackB: bmRunnerB?.depthBack || prev?.bookmakerDepthBackB || '100',
          bookmakerDepthLayB: bmRunnerB?.depthLay || prev?.bookmakerDepthLayB || '100',
          bookmakerMarketStatus: data.bookmakerMarketStatus || prev?.bookmakerMarketStatus || 'OPEN',
          tossBackA: data.tossBackA !== undefined ? data.tossBackA : prev?.tossBackA,
          tossLayA: data.tossLayA !== undefined ? data.tossLayA : prev?.tossLayA,
          tossBackB: data.tossBackB !== undefined ? data.tossBackB : prev?.tossBackB,
          tossLayB: data.tossLayB !== undefined ? data.tossLayB : prev?.tossLayB,
          tossMarketStatus: data.tossMarketStatus !== undefined ? data.tossMarketStatus : prev?.tossMarketStatus,
          lastUpdated: data.updatedAt || new Date()
        }));
      }
    };

    const handleOpenBetMatched = (data) => {
      if (isSameMatch(data?.matchId, matchId)) {
        const incomingId = data?.formattedBet?.id || data?.bet?._id;
        if (incomingId && recentLocalBetIdsRef.current.has(String(incomingId)) && !isAdmin) {
          return;
        }
        if (data?.formattedBet) {
          const item = data.formattedBet;
          const isOpen = data.isOpenBet || ['open', 'unmatched', 'pending'].includes(String(item.status || '').toLowerCase());
          setBetsData(prev => {
            const existsOpen = (prev.openBets || []).some(b => String(b.id || b._id) === String(item.id));
            const existsMatched = (prev.matchedBets || []).some(b => String(b.id || b._id) === String(item.id));
            if (existsOpen || existsMatched) return prev;
            return {
              ...prev,
              openBets: isOpen ? [item, ...(prev.openBets || [])] : prev.openBets,
              matchedBets: !isOpen ? [item, ...(prev.matchedBets || [])] : prev.matchedBets,
            };
          });
        }
        fetchBetsAndExposure();
      }
    };

    socket.on('market_odds_update', handleMarketOddsUpdate);
    socket.on('fancy_market_update', handleFancyUpdate);
    socket.on('betfair_fancy_market_update', handleBetfairFancyUpdate);
    socket.on('figure_market_update', handleFigureUpdate);
    socket.on('even_odd_market_update', handleEvenOddUpdate);
    socket.on('tied_match_market_update', handleTiedMatchUpdate);
    socket.on('live_score_update', handleLiveScore);
    socket.on('ball_event_update', handleBallEventUpdate);
    socket.on('match_updated', handleMatchUpdate);
    socket.on('match_settled', handleMatchSettled);
    socket.on('match_result', handleMatchSettled);
    socket.on('toss_odds_update', handleTossUpdate);
    socket.on('toss_settled', handleTossUpdate);
    socket.on('open_bet_matched', handleOpenBetMatched);
    socket.on('bet_placed', handleOpenBetMatched);
    socket.on('bet_settled', handleOpenBetMatched);
    socket.on('bet_cancelled', handleOpenBetMatched);

    return () => {
      if (typeof socket.emit === 'function') {
        socket.emit('leave_match', matchId);
        socket.emit('leave_match', String(matchId).toLowerCase());
      }
      socket.off('market_odds_update', handleMarketOddsUpdate);
      socket.off('fancy_market_update', handleFancyUpdate);
      socket.off('betfair_fancy_market_update', handleBetfairFancyUpdate);
      socket.off('figure_market_update', handleFigureUpdate);
      socket.off('even_odd_market_update', handleEvenOddUpdate);
      socket.off('tied_match_market_update', handleTiedMatchUpdate);
      socket.off('live_score_update', handleLiveScore);
      socket.off('ball_event_update', handleBallEventUpdate);
      socket.off('match_updated', handleMatchUpdate);
      socket.off('match_settled', handleMatchSettled);
      socket.off('match_result', handleMatchSettled);
      socket.off('toss_odds_update', handleTossUpdate);
      socket.off('toss_settled', handleTossUpdate);
      socket.off('open_bet_matched', handleOpenBetMatched);
      socket.off('bet_placed', handleOpenBetMatched);
      socket.off('bet_settled', handleOpenBetMatched);
      socket.off('bet_cancelled', handleOpenBetMatched);
    };
  }, [socket, matchId]);

  const rawMatch = cricketMatches?.find(m => {
    const a = String(m.matchId || '').trim().toLowerCase();
    const b = String(matchId || '').trim().toLowerCase();
    return a === b || a.replace(/^id/, '') === b.replace(/^id/, '');
  });
  const actualMatch = (rawMatch || fetchedMatch) ? {
    ...(rawMatch || {}),
    ...(fetchedMatch || {}),
    fancyMarkets: fetchedMatch?.fancyMarkets ?? rawMatch?.fancyMarkets ?? [],
    betfairFancyMarkets: fetchedMatch?.betfairFancyMarkets ?? rawMatch?.betfairFancyMarkets ?? [],
    matchOddsDepth: fetchedMatch?.matchOddsDepth ?? rawMatch?.matchOddsDepth ?? null,
    figureMarkets: fetchedMatch?.figureMarkets ?? rawMatch?.figureMarkets ?? [],
    evenOddMarkets: fetchedMatch?.evenOddMarkets ?? rawMatch?.evenOddMarkets ?? [],
    tiedMatchMarket: fetchedMatch?.tiedMatchMarket ?? rawMatch?.tiedMatchMarket ?? null,
    score: { ...(rawMatch?.score || {}), ...(fetchedMatch?.score || {}) }
  } : null;

  const explicitlyCompleted = Boolean(
    fetchedMatch &&
    (fetchedMatch.isCompleted === true ||
      fetchedMatch.status === 'completed' ||
      fetchedMatch.status === 'resulted' ||
      Boolean(fetchedMatch.winner))
  );
  const isCompleted = explicitlyCompleted || Boolean(
    actualMatch &&
    actualMatch.status !== 'live' && // Live unless authoritative completion signal arrived
    (actualMatch.isCompleted === true ||
      actualMatch.status === 'completed' ||
      actualMatch.status === 'resulted' ||
      Boolean(actualMatch.winner))
  );
  const winner = actualMatch?.winner || null;

  const isRunnerWinner = (runnerName) => {
    if (!isCompleted || !winner || !runnerName) return false;
    const cleanR = runnerName.replace(/\s+bm$/i, '').trim().toLowerCase();
    const cleanW = String(winner).replace(/\s+bm$/i, '').trim().toLowerCase();
    return cleanR === cleanW || cleanR.includes(cleanW) || cleanW.includes(cleanR);
  };

  const parsedStartMs = actualMatch?.startTime ? new Date(actualMatch.startTime).getTime() : NaN;
  const hasValidStartTime = Number.isFinite(parsedStartMs);
  const startTimeObj = hasValidStartTime ? new Date(parsedStartMs) : new Date();
  const formattedDate = hasValidStartTime ? startTimeObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : "";
  const formattedTime = hasValidStartTime ? startTimeObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }).toLowerCase() : "";

  // Today check for odds visibility
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
  const isToday = actualMatch ? (startTimeObj >= todayStart && startTimeObj < todayEnd) : false;
  const isLive = Boolean(actualMatch && (actualMatch.status === 'live' || actualMatch.inplay === true)) && !isCompleted;
  // In-play markets (Fancy-2, Figure, Even-Odd, Others/Tied) strictly show when match is LIVE
  const showLiveMarkets = isLive;

  const showOdds = !isCompleted && (isLive || isToday || (actualMatch && actualMatch.backOddsA));

  const isMatchLive = actualMatch ? (actualMatch.status === 'live' || (actualMatch.startTime && new Date() >= new Date(actualMatch.startTime))) : false;
  const hasOversStarted = Boolean(actualMatch?.score?.overs && parseFloat(String(actualMatch.score.overs)) > 0);
  // Toss decision banner ("OPT TO BAT / BOWL") shows after toss result and hides once the match starts
  const isMatchStarted = Boolean(isLive || isCompleted || isMatchLive || hasOversStarted);

  // Toss Settled Check: true if winner declared, tossSettled flag true, or match in-play and toss closed
  const isTossSettled = Boolean(
    actualMatch?.tossSettled ||
    actualMatch?.tossWinner ||
    (actualMatch?.tossMarketStatus === 'CLOSED' && (actualMatch?.status === 'live' || actualMatch?.isCompleted || isMatchLive))
  );

  useEffect(() => {
    if (initialTossSettledRef.current === null && actualMatch) {
      initialTossSettledRef.current = isTossSettled;
    }
  }, [actualMatch, isTossSettled]);

  // Derive effective settled timestamp
  const effectiveSettledAt = useMemo(() => {
    if (!isTossSettled) return null;

    // In real cricket, the toss happens 30 minutes before the match start time.
    // If the match has a startTime, that is the definitive physical anchor for when the toss took place.
    if (actualMatch?.startTime) {
      const startMs = new Date(actualMatch.startTime).getTime();
      const tossScheduledMs = startMs - (30 * 60 * 1000);

      // If tossSettledAt is present and was recorded before start time, use it
      if (actualMatch?.tossSettledAt) {
        const settledMs = new Date(actualMatch.tossSettledAt).getTime();
        if (settledMs <= startMs) {
          return settledMs;
        }
      }

      // If match has started or is live, the toss took place at tossScheduledMs (~30m before start)
      if (Date.now() >= startMs || actualMatch?.status === 'live' || isMatchLive) {
        return tossScheduledMs;
      }
    }

    if (actualMatch?.tossSettledAt) return new Date(actualMatch.tossSettledAt).getTime();
    if (actualMatch?.lastUpdated) return new Date(actualMatch.lastUpdated).getTime();
    if (actualMatch?.updatedAt) return new Date(actualMatch.updatedAt).getTime();
    return null;
  }, [isTossSettled, actualMatch?.tossSettledAt, actualMatch?.startTime, actualMatch?.status, isMatchLive, actualMatch?.lastUpdated, actualMatch?.updatedAt]);

  // Is toss already past the 20-minute window? (Synchronous check on render prevents UI flicker)
  // Logic: 
  // 1. If match has already started or is live/completed, the toss is ALWAYS >20 minutes old (toss occurs 30m before start).
  // 2. If toss was settled for an upcoming match, it remains visible for exactly 20 minutes from settlement, then auto-hides.
  const isTossExpired = useMemo(() => {
    if (!isTossSettled) return false;

    // Live or completed matches: toss took place before match began (>30m ago), so toss UI must be hidden
    if (actualMatch?.status === 'live' || actualMatch?.isCompleted || isMatchLive) {
      return true;
    }

    if (effectiveSettledAt) {
      return (Date.now() - effectiveSettledAt) >= TOSS_HIDE_DELAY_MS;
    }

    return false;
  }, [isTossSettled, effectiveSettledAt, actualMatch?.status, actualMatch?.isCompleted, isMatchLive]);

  // 20-minute auto-hide timer: After toss result is declared, keep showing for 20 minutes then hide
  useEffect(() => {
    if (!isTossSettled || tossAutoRemoved || isTossExpired) return;

    const settledTime = effectiveSettledAt || Date.now();
    const hideAt = settledTime + TOSS_HIDE_DELAY_MS;
    const now = Date.now();

    // Already past 20 minutes — hide immediately
    if (now >= hideAt) {
      setTossAutoRemoved(true);
      setTossHideCountdown(null);
      if (activeTab === 'Toss') setActiveTab('ALL');
      return;
    }

    // Set initial countdown
    const remainMs = hideAt - now;
    setTossHideCountdown(Math.ceil(remainMs / 60000));

    // Tick every 15 seconds to update the countdown
    const ticker = setInterval(() => {
      const remaining = hideAt - Date.now();
      if (remaining <= 0) {
        setTossAutoRemoved(true);
        setTossHideCountdown(null);
        setActiveTab(prev => prev === 'Toss' ? 'ALL' : prev);
        clearInterval(ticker);
      } else {
        setTossHideCountdown(Math.ceil(remaining / 60000));
      }
    }, 15000);

    // Also set a precise timeout for the exact hide moment
    const hideTimeout = setTimeout(() => {
      setTossAutoRemoved(true);
      setTossHideCountdown(null);
      setActiveTab(prev => prev === 'Toss' ? 'ALL' : prev);
      clearInterval(ticker);
    }, remainMs);

    return () => {
      clearInterval(ticker);
      clearTimeout(hideTimeout);
    };
  }, [isTossSettled, effectiveSettledAt, isTossExpired, tossAutoRemoved, activeTab]);

  // Live countdown to remove toss market from UI when declared in real-time (4s flash notification)
  useEffect(() => {
    if (!tossLiveNotification) return;
    if (tossLiveNotification.secondsLeft <= 0) {
      setTossLiveNotification(null);
      return;
    }
    const timer = setInterval(() => {
      setTossLiveNotification(prev => {
        if (!prev) return null;
        if (prev.secondsLeft <= 1) return null;
        return { ...prev, secondsLeft: prev.secondsLeft - 1 };
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [tossLiveNotification]);

  // Toss market visibility:
  // - Before settlement: show (not settled, not auto-removed)
  // - After settlement: show for 20 minutes (isTossSettled=true but tossAutoRemoved=false and !isTossExpired)
  // - After 20 minutes: hide (isTossExpired=true or tossAutoRemoved=true)
  // - Live notification banner always shows during its countdown
  const isTossVisible = (!isTossExpired && !tossAutoRemoved) || Boolean(tossLiveNotification);

  const availableTabs = useMemo(() => [
    'ALL',
    'Bookmaker',
    'BetFair-Fancy',
    ...(isTossVisible ? ['Toss'] : []),
    'Fancy-2',
    'Figure',
    'Even-Odd',
    'Others',
    'Score Card'
  ], [isTossVisible]);

  useEffect(() => {
    if (!availableTabs.includes(activeTab)) {
      setActiveTab('ALL');
    }
  }, [availableTabs, activeTab]);

  // Live countdown timer matching screenshot
  useEffect(() => {
    if (!actualMatch?.startTime) return;
    const calculateRemaining = () => {
      const diff = new Date(actualMatch.startTime) - new Date();
      if (diff <= 0) {
        setRemainingTime(actualMatch.status === 'live' ? "In Play" : "00:00:00");
        return;
      }
      const hours = Math.floor(diff / (1000 * 60 * 60));
      const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
      const secs = Math.floor((diff % (1000 * 60)) / 1000);
      const pad = (n) => String(n).padStart(2, '0');
      setRemainingTime(`${pad(hours)}:${pad(mins)}:${pad(secs)}`);
    };
    calculateRemaining();
    const timer = setInterval(calculateRemaining, 1000);
    return () => clearInterval(timer);
  }, [actualMatch?.startTime, actualMatch?.status]);

  // Relative schedule string e.g. "in a day | Sep 27 3:00 pm | Winners: 1"
  let relativeSchedule = "";
  if (actualMatch?.status === 'live') {
    relativeSchedule = "LIVE NOW";
  } else if (actualMatch?.startTime) {
    const diffHours = (new Date(actualMatch.startTime) - new Date()) / (1000 * 60 * 60);
    if (diffHours <= 0) {
      relativeSchedule = "Started";
    } else if (diffHours < 24) {
      relativeSchedule = "Today";
    } else if (diffHours >= 24 && diffHours < 48) {
      relativeSchedule = "in a day";
    } else {
      relativeSchedule = `in ${Math.floor(diffHours / 24)} days`;
    }
  }

  const elapsedFormatted = useMemo(() => {
    if (!actualMatch?.startTime) return "00:00:00";
    try {
      const start = new Date(actualMatch.startTime).getTime();
      const end = actualMatch?.lastUpdated ? new Date(actualMatch.lastUpdated).getTime() : start;
      const diffSec = Math.max(0, Math.floor((end - start) / 1000));
      const hours = String(Math.floor(diffSec / 3600)).padStart(2, '0');
      const mins = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
      const secs = String(diffSec % 60).padStart(2, '0');
      return `${hours}:${mins}:${secs}`;
    } catch {
      return "00:00:00";
    }
  }, [actualMatch?.startTime, actualMatch?.lastUpdated]);

  const prevOddsRef = useRef({});
  const flashTimerRef = useRef(null);

  useEffect(() => {
    if (!actualMatch) return;
    const currentOdds = {
      backA: actualMatch.backOddsA,
      layA: actualMatch.layOddsA,
      backB: actualMatch.backOddsB,
      layB: actualMatch.layOddsB,
      tossBackA: actualMatch.tossBackA,
      tossLayA: actualMatch.tossLayA,
      tossBackB: actualMatch.tossBackB,
      tossLayB: actualMatch.tossLayB,
    };

    const newFlash = {};
    Object.keys(currentOdds).forEach(key => {
      if (prevOddsRef.current[key] !== undefined && prevOddsRef.current[key] !== currentOdds[key]) {
        newFlash[key] = true;
      }
    });
    prevOddsRef.current = currentOdds;

    if (Object.keys(newFlash).length > 0) {
      setFlash(prev => ({ ...prev, ...newFlash }));
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => {
        flashTimerRef.current = null;
        setFlash({});
      }, 300);
    }
  }, [
    actualMatch?.lastUpdated || "",
    actualMatch?.backOddsA,
    actualMatch?.backOddsB,
    actualMatch?.layOddsA,
    actualMatch?.layOddsB,
    actualMatch?.tossBackA,
    actualMatch?.tossBackB,
    actualMatch?.tossLayA,
    actualMatch?.tossLayB
  ]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  // ── Score staleness ticker ─────────────────────────────────────────────────
  // Updates every second so users can see exactly how old the displayed score is.
  // Turns amber at 30s, red at 60s — signals upstream OddsPapi source delay.
  useEffect(() => {
    const computeAge = () => {
      const lu = actualMatch?.score?.lastUpdated;
      if (!lu) { setScoreAgeSec(0); return; }
      const diff = Math.floor((Date.now() - new Date(lu).getTime()) / 1000);
      setScoreAgeSec(Math.max(0, diff));
    };
    computeAge();
    const id = setInterval(computeAge, 1000);
    return () => clearInterval(id);
  }, [actualMatch?.score?.lastUpdated]);

  // ── Ball-by-Ball Event Classification & Audible Voice Commentary ───────────
  useEffect(() => {
    if (typeof window === "undefined") return;
    const apiBase = getApiUrl();
    preloadCommentaryAudio(apiBase);
    const unlock = () => unlockBallAudio(apiBase);
    window.addEventListener("pointerdown", unlock, { passive: true, once: true });
    window.addEventListener("keydown", unlock, { passive: true, once: true });
    window.addEventListener("touchstart", unlock, { passive: true, once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      window.removeEventListener("touchstart", unlock);
    };
  }, []);

  useEffect(() => {
    lastSpokenBallKeyRef.current = null;
    prevScoreSnapRef.current = null;
    resetMatchCommentaryState(matchId);
  }, [matchId]);

  const liveBallDisplay = useMemo(
    () => resolveBallDisplay(actualMatch, prevScoreSnapRef.current),
    [actualMatch]
  );

  useEffect(() => {
    if (!actualMatch?.score) return;
    const sc = actualMatch.score;
    const isTeamB = sc.battingTeam === "teamB" || (Number(sc.target) > 0 && !sc.battingTeam);
    const runsStr = isTeamB ? sc.teamB_runs : sc.teamA_runs;
    const curRuns = parseInt(String(runsStr || "0").split(/[\/&]/).pop().trim(), 10) || 0;
    const curWkts = Number(isTeamB ? (sc.teamB_wickets ?? sc.wickets ?? 0) : (sc.teamA_wickets ?? sc.wickets ?? 0)) || 0;
    prevScoreSnapRef.current = {
      runs: curRuns,
      wickets: curWkts,
      overs: String(sc.overs || "0"),
      innings: Number(sc.innings) || 1,
    };
  }, [
    actualMatch?.score?.teamA_runs,
    actualMatch?.score?.teamB_runs,
    actualMatch?.score?.wickets,
    actualMatch?.score?.overs,
    actualMatch?.score?.innings,
    actualMatch?.score?.battingTeam,
  ]);

  useEffect(() => {
    if (!matchId || !liveBallDisplay.ballKey || !liveBallDisplay.speakText) return;
    const isNewDelivery = consumeBallCommentaryEvent(matchId, liveBallDisplay);
    if (!isNewDelivery) return;
    lastSpokenBallKeyRef.current = liveBallDisplay.ballKey;
    setBallEventFlash(true);
    const t = setTimeout(() => setBallEventFlash(false), 750);
    if (soundEnabled) {
      speakBallCommentary(liveBallDisplay.speakText, liveBallDisplay.tone, {
        audioClip: liveBallDisplay.audioClip,
        apiBaseUrl: getApiUrl(),
      });
    }
    return () => clearTimeout(t);
  }, [matchId, liveBallDisplay, soundEnabled]);

  const handleToggleCommentarySound = useCallback(() => {
    const apiBase = getApiUrl();
    unlockBallAudio(apiBase);
    setSoundEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("bpx_ball_voice_enabled", String(next));
      } catch {}
      if (next) {
        const msg = liveBallDisplay.speakText || "Commentary on";
        speakBallCommentary(msg, liveBallDisplay.tone || "runs", {
          audioClip: liveBallDisplay.audioClip || "commentary-on",
          apiBaseUrl: apiBase,
        });
      } else if (typeof window !== "undefined" && "speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {}
      }
      return next;
    });
  }, [liveBallDisplay.speakText, liveBallDisplay.tone]);

  const handleDeclareTossWinner = async (winner) => {
    if (!window.confirm(`Declare "${winner}" as Toss Winner? This will immediately settle all toss bets.`)) return;
    try {
      const raw = localStorage.getItem("user_session");
      const token = raw ? JSON.parse(raw).token : '';
      const res = await fetch(`${getApiUrl()}/api/admin/declare-toss-winner`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        body: JSON.stringify({ matchId: actualMatch.matchId, tossWinner: winner })
      });
      const resData = await res.json();
      if (res.ok && resData.success) {
        setTossLiveNotification({ winner, secondsLeft: 4 });
        fetchBetsAndExposure();
      } else {
        alert(resData.error || "Failed to declare toss winner");
      }
    } catch (e) {
      alert("Error declaring toss winner");
    }
  };

  if (!actualMatch) return <div className="p-10 text-center text-gray-500 font-bold uppercase tracking-widest text-xs">Loading Match Data...</div>;

  const matchName = `${actualMatch.teamA} v ${actualMatch.teamB}`;

  const isTestMatch = isTestMatchFormat(actualMatch);
  const tiedMatchData = !isTestMatch ? (actualMatch.tiedMatchMarket || getDefaultTiedMatchMarket()) : null;
  const betfairFancyMarkets = Array.isArray(actualMatch.betfairFancyMarkets) ? actualMatch.betfairFancyMarkets : [];

  const buildRunnerDepth = (depthArr, fallbackPrice, fallbackVol) => {
    if (showOdds && Array.isArray(depthArr) && depthArr.length > 0) {
      return depthArr.slice(0, 3);
    }
    if (showOdds && fallbackPrice && fallbackPrice !== '-') {
      return [{ price: fallbackPrice, volume: fallbackVol || "0" }];
    }
    return [];
  };

  const runners = [
    {
      name: actualMatch.teamA,
      back: showOdds ? (actualMatch.backOddsA || "-") : "-",
      backVol: showOdds ? (actualMatch.depthBackA || "0") : "0",
      lay: showOdds ? (actualMatch.layOddsA || "-") : "-",
      layVol: showOdds ? (actualMatch.depthLayA || "0") : "0",
      backOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.teamABack, actualMatch.backOddsA, actualMatch.depthBackA),
      layOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.teamALay, actualMatch.layOddsA, actualMatch.depthLayA),
      flash: { back: flash.backA, lay: flash.layA }
    },
    {
      name: actualMatch.teamB,
      back: showOdds ? (actualMatch.backOddsB || "-") : "-",
      backVol: showOdds ? (actualMatch.depthBackB || "0") : "0",
      lay: showOdds ? (actualMatch.layOddsB || "-") : "-",
      layVol: showOdds ? (actualMatch.depthLayB || "0") : "0",
      backOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.teamBBack, actualMatch.backOddsB, actualMatch.depthBackB),
      layOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.teamBLay, actualMatch.layOddsB, actualMatch.depthLayB),
      flash: { back: flash.backB, lay: flash.layB }
    }
  ];

  const derivedDrawBack = actualMatch.backOddsDraw || (isTestMatch && actualMatch.backOddsA > 1 && actualMatch.backOddsB > 1
    ? Number((1 / Math.max(0.20, 1.02 - (1 / actualMatch.backOddsA + 1 / actualMatch.backOddsB))).toFixed(2))
    : null);
  const derivedDrawLay = actualMatch.layOddsDraw || (derivedDrawBack ? Number((derivedDrawBack + 0.02).toFixed(2)) : null);

  if (isTestMatch) {
    runners.push({
      name: "The Draw",
      back: showOdds ? (derivedDrawBack || "-") : "-",
      backVol: showOdds ? (actualMatch.depthBackDraw || "100") : "0",
      lay: showOdds ? (derivedDrawLay || "-") : "-",
      layVol: showOdds ? (actualMatch.depthLayDraw || "100") : "0",
      backOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.drawBack, derivedDrawBack, actualMatch.depthBackDraw || "100"),
      layOdds: buildRunnerDepth(actualMatch.matchOddsDepth?.drawLay, derivedDrawLay, actualMatch.depthLayDraw || "100"),
      flash: { back: flash.backDraw, lay: flash.layDraw }
    });
  }

  // Real cricket logic: if match is live, completed, or toss settled, Toss is closed
  const isUpcomingFutureMatch = actualMatch?.status === 'upcoming' && actualMatch?.startTime && new Date(actualMatch.startTime) > new Date() && !actualMatch?.tossWinner;
  const isTossClosed = !isUpcomingFutureMatch && (isCompleted || isMatchLive || actualMatch.tossMarketStatus === 'CLOSED' || Boolean(actualMatch.tossWinner));

  const tossRunners = [
    {
      name: `${actualMatch.teamA} To Win The Toss`,
      team: actualMatch.teamA,
      back: isTossClosed ? "-" : (actualMatch.tossBackA || 1.98),
      backVol: isTossClosed ? "0" : (actualMatch.tossDepthBackA || "100"),
      lay: isTossClosed ? "-" : (actualMatch.tossLayA || 2.02),
      layVol: isTossClosed ? "0" : (actualMatch.tossDepthLayA || "100"),
      flash: { back: flash.tossBackA, lay: flash.tossLayA }
    },
    {
      name: `${actualMatch.teamB} To Win The Toss`,
      team: actualMatch.teamB,
      back: isTossClosed ? "-" : (actualMatch.tossBackB || 1.98),
      backVol: isTossClosed ? "0" : (actualMatch.tossDepthBackB || "100"),
      lay: isTossClosed ? "-" : (actualMatch.tossLayB || 2.02),
      layVol: isTossClosed ? "0" : (actualMatch.tossDepthLayB || "100"),
      flash: { back: flash.tossBackB, lay: flash.tossLayB }
    }
  ];

  // Calculate dynamic Bookmaker odds (exact BPExch complementary zero-overround presentation)
  const fallbackBm = showOdds ? deriveComplementaryBookmakerOdds({
    backOddsA: actualMatch.backOddsA,
    layOddsA: actualMatch.layOddsA,
    backOddsB: actualMatch.backOddsB,
    layOddsB: actualMatch.layOddsB,
    backOddsDraw: actualMatch.backOddsDraw,
    layOddsDraw: actualMatch.layOddsDraw,
    isTestMatch,
  }) : {};
  const bmBackOddsA = actualMatch.bookmakerBackA || fallbackBm.bmBackA || null;
  const bmLayOddsA = actualMatch.bookmakerLayA || fallbackBm.bmLayA || null;
  const bmBackOddsB = actualMatch.bookmakerBackB || fallbackBm.bmBackB || null;
  const bmLayOddsB = actualMatch.bookmakerLayB || fallbackBm.bmLayB || null;
  const bmBackOddsDraw = actualMatch.bookmakerBackDraw || fallbackBm.bmBackDraw || null;
  const bmLayOddsDraw = actualMatch.bookmakerLayDraw || fallbackBm.bmLayDraw || null;

  const statusLower = String(actualMatch.score?.statusText || actualMatch.statusText || '').toLowerCase();
  const isStumps = Boolean(
    statusLower.includes('stump') ||
    statusLower.includes('lunch') ||
    statusLower.includes('tea')
  );

  const isBookmakerSuspended = actualMatch.bookmakerMarketStatus === 'SUSPENDED' || isStumps || (!bmBackOddsA && !bmBackOddsB);

  const bookmakerRunners = [
    {
      name: actualMatch.teamA,
      back: bmBackOddsA || "-",
      backVol: actualMatch.bookmakerDepthBackA || "100",
      lay: bmLayOddsA || "-",
      layVol: actualMatch.bookmakerDepthLayA || "100",
      flash: { back: flash.backA, lay: flash.layA }
    },
    {
      name: actualMatch.teamB,
      back: bmBackOddsB || "-",
      backVol: actualMatch.bookmakerDepthBackB || "100",
      lay: bmLayOddsB || "-",
      layVol: actualMatch.bookmakerDepthLayB || "100",
      flash: { back: flash.backB, lay: flash.layB }
    }
  ];

  if (isTestMatch) {
    bookmakerRunners.push({
      name: "The Draw",
      back: bmBackOddsDraw || "-",
      backVol: actualMatch.bookmakerDepthBackDraw || "100",
      lay: bmLayOddsDraw || "-",
      layVol: actualMatch.bookmakerDepthLayDraw || "100",
      flash: { back: flash.backDraw, lay: flash.layDraw }
    });
  }

  return (
    <div className="flex flex-col bg-[#eaedf1] h-full pb-6 lg:pb-0 font-sans">

      {/* 1. BPEXCH-STYLE HEADER SECTION */}
      <div className="order-1 shrink-0 bg-[#243f55] m-2 rounded-sm overflow-hidden shadow-md">
        {/* Top In-App Back Navigation */}
        <div className="px-3 py-2 flex items-center justify-between border-b border-white/10 bg-[#1d3548]">
          <button
            onClick={goToHome}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-white/10 hover:bg-white/20 active:scale-95 text-white hover:text-[#00c766] rounded text-xs font-bold transition-all cursor-pointer shadow-sm"
            title="Back to All Matches"
          >
            <ArrowLeft size={14} />
            <span>Back to Matches</span>
          </button>
          <div className="text-[11px] font-bold text-gray-300 tracking-wide uppercase">
            Cricket Exchange
          </div>
        </div>

        <div className="flex items-start justify-between px-4 pt-3 pb-2">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 text-[11px] text-[#00c766] font-black uppercase tracking-wider">
              <Clock size={12} strokeWidth={3} className="text-[#00c766]" />
              <span>{relativeSchedule ? `${relativeSchedule} | ` : ""}{formattedDate} {formattedTime} | Winners: 1</span>
            </div>
            <h1 className="text-xl md:text-2xl font-black text-white tracking-tight leading-tight">
              {matchName}
            </h1>
            <div className="text-[12px] font-bold text-white tracking-wide">
              Remaining : <span className="font-mono">{remainingTime || "00:00:00"}</span>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-gray-300 font-bold cursor-pointer select-none mt-0.5">
              <input
                type="checkbox"
                checked={keepDisplayOn}
                onChange={(e) => setKeepDisplayOn(e.target.checked)}
                className="w-3.5 h-3.5 accent-[#00c766] rounded-sm"
              />
              <span>Keep Display On</span>
            </label>
          </div>

          <div className="flex flex-col items-end pt-1">
            <span className="text-[#00c766] font-black text-2xl tracking-tighter uppercase">
              {actualMatch.status === 'completed' ? 'CLOSED' : 'OPEN'}
            </span>
          </div>
        </div>

        {/* BPEXCH ALL / BOOKMAKER / FANCY-2 / FIGURE / EVEN-ODD / OTHERS TABS */}
        <div className="flex items-center gap-2 px-4 py-2 bg-[#1b3447] border-t border-white/5 overflow-x-auto no-scrollbar">
          {availableTabs.map((tab) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`px-5 py-1.5 rounded-[4px] text-[12px] font-black uppercase tracking-wider transition-all whitespace-nowrap cursor-pointer shadow-sm ${activeTab === tab
                ? 'bg-black text-white shadow-md'
                : 'bg-[#00a86b] hover:bg-[#00935d] text-white'
                }`}
            >
              {tab}
            </button>
          ))}
        </div>

        {/* BPEXCH LIVE SCORE, TOSS DECISION & BALL CHALOO STRIP */}
        {(showLiveMarkets || (!isMatchStarted && Boolean(actualMatch?.tossWinner))) && (() => {
          const sc = actualMatch?.score || {};
          const isTeamBBatting = sc.battingTeam === 'teamB' || (Number(sc.target) > 0 && !sc.battingTeam);
          const activeTeamName = isTeamBBatting ? (actualMatch.teamB || 'Team B') : (actualMatch.teamA || 'Team A');
          const teamCode = activeTeamName ? (activeTeamName.length <= 4 ? activeTeamName.toUpperCase() : activeTeamName.slice(0, 3).toUpperCase()) : 'BAT';
          const activeRunsStr = isTeamBBatting ? (sc.teamB_runs || '0') : (sc.teamA_runs || '0');
          let runs = '0';
          let wickets = isTeamBBatting ? (sc.teamB_wickets ?? sc.wickets ?? '0') : (sc.teamA_wickets ?? sc.wickets ?? '0');
          if (activeRunsStr) {
            const parts = String(activeRunsStr).split(/[\/-]/);
            runs = parts[0] || '0';
            if (parts[1] !== undefined && parts[1] !== '') wickets = parts[1];
          }
          const overs = sc.overs || '0';
          const crr = sc.runRate || sc.crr || '0';
          const rrr = sc.reqRunRate || '0.00';
          const target = sc.target || 0;
          const remRuns = sc.remRuns || (target > 0 ? Math.max(0, target - Number(runs)) : 0);
          const remBalls = sc.remBalls || 0;
          const rawThisOver = Array.isArray(sc.thisOver) && sc.thisOver.length > 0 ? sc.thisOver : [];
          const thisOverList = rawThisOver
            .map(b => String(b ?? '').trim().replace(/^([46])B$/i, '$1'))
            .filter(Boolean)
            .slice(-6);
          const tossBannerText = formatTossBannerText(
            actualMatch?.tossWinner ?? sc?.tossWinner,
            actualMatch?.tossDecision ?? sc?.tossDecision
          );

          return (
            <div>
              <div className="flex items-center justify-between px-3 sm:px-4 py-2 bg-[#0e1f2c] border-t border-white/10 text-white">
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-3 flex-wrap">
                    <span className="font-black text-sm text-white tracking-wide">
                      {teamCode} {runs}/{wickets} ({overs})
                    </span>
                    <span className="text-[11px] font-bold text-gray-300">
                      CRR: <span className="text-[#00e676] font-extrabold">{crr}</span>
                    </span>
                    {Number(target) > 0 && (
                      <span className="text-[11px] font-bold text-gray-300">
                        Target: <span className="text-sky-400 font-extrabold">{target}</span>
                      </span>
                    )}
                  </div>
                  {!isMatchStarted && tossBannerText && (
                    <div className="text-xs sm:text-[13px] font-black text-[#00e676] uppercase tracking-wide leading-snug">
                      {tossBannerText}
                    </div>
                  )}
                  <div className="text-[10px] font-semibold text-gray-300 flex items-center gap-2 sm:gap-3 flex-wrap">
                    <div className="flex items-center gap-1 flex-wrap">
                      <span>This Over :</span>
                      {thisOverList.length > 0 ? (
                        <div className="inline-flex items-center gap-1 ml-0.5">
                          {thisOverList.map((ball, bIdx) => {
                            const isLatest = bIdx === thisOverList.length - 1;
                            const upper = String(ball).toUpperCase();
                            const isW = upper === 'W' || upper.endsWith('+W');
                            const isFour = upper === '4';
                            const isSix = upper === '6';
                            const isExtra = upper.includes('WD') || upper.includes('NB') || upper.includes('LB') || /^(\d+)?B$/.test(upper);
                            const chipCls = isW
                              ? 'bg-red-600 text-white'
                              : isSix
                                ? 'bg-amber-400 text-gray-950'
                                : isFour
                                  ? 'bg-sky-400 text-gray-950'
                                  : isExtra
                                    ? 'bg-amber-600 text-white'
                                    : (upper === '0' || upper === '•')
                                      ? 'bg-white/15 text-gray-200'
                                      : 'bg-emerald-500/30 text-white';
                            return (
                              <span
                                key={`${bIdx}-${ball}`}
                                className={`min-w-[18px] h-[18px] px-1 inline-flex items-center justify-center rounded-full font-mono text-[10px] font-black transition-all ${chipCls} ${isLatest ? 'ring-1.5 ring-[#00e676] scale-105' : ''}`}
                              >
                                {ball}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="font-mono text-gray-400 font-bold ml-1">-</span>
                      )}
                    </div>
                    {Number(remBalls) > 0 && Number(remRuns) > 0 && (
                      <span className="text-emerald-300 font-bold">{remRuns} of {remBalls} balls</span>
                    )}
                    {Number(rrr) > 0 && (
                      <span className="text-amber-400 font-extrabold">RRR: {rrr}</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 text-xs font-black uppercase">
                  <span
                    className={`tracking-widest transition-transform duration-200 ${getBallEventToneClass(liveBallDisplay.tone)} ${ballEventFlash ? "scale-110 brightness-125" : ""}`}
                    title={actualMatch?.score?.lastBall || liveBallDisplay.label}
                  >
                    {liveBallDisplay.label}
                  </span>
                  <button
                    type="button"
                    onClick={handleToggleCommentarySound}
                    className={`p-1 rounded transition-colors cursor-pointer ${soundEnabled ? "text-[#00e676] hover:bg-white/10" : "text-gray-400 hover:bg-white/10 hover:text-white"}`}
                    title={soundEnabled ? "Ball commentary ON (Click to mute)" : "Ball commentary OFF (Click to unmute)"}
                    aria-label={soundEnabled ? "Mute ball commentary" : "Unmute ball commentary"}
                  >
                    {soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
      </div>

      {/* 2. MATCH ODDS MARKET SECTION */}
      {(activeTab === 'ALL' || activeTab === 'Match Odds') && (
        <div className="order-2 flex flex-col px-2 mb-2">
          <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
            {/* Market Header Tab */}
            <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
              <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                <div className={`w-4 h-4 sm:w-5 sm:h-5 ${isCompleted ? 'bg-purple-600' : 'bg-[#00c766] animate-pulse'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                  <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                </div>
                <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                  {isCompleted ? (
                    <span className="flex items-center gap-1.5 text-white truncate">
                      <span className="truncate">{matchName} - Match Odds</span>
                      <span className="text-pink-300 font-extrabold">SUSPENDED</span>
                      <Lock size={13} className="text-white inline shrink-0" />
                    </span>
                  ) : (
                    <>
                      MATCH ODDS <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: 5M)</span>
                      <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                    </>
                  )}
                </span>
              </div>
              {!isCompleted ? (
                <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                  <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                  <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1">LAY</div>
                </div>
              ) : (
                <div className="text-[11px] font-black tracking-widest uppercase text-emerald-200 shrink-0">
                  CLOSED
                </div>
              )}
            </div>

            {/* Completed Match Subheader matching bpexch.org */}
            {isCompleted ? (
              <div className="bg-[#f0f2f5] text-[#333333] text-[12px] font-bold px-3 py-1.5 flex items-center justify-between border-b border-gray-200">
                <span>{formattedDate} {formattedTime}</span>
                <span>Elapsed: {elapsedFormatted}</span>
              </div>
            ) : (actualMatch.score?.statusText || actualMatch.statusText) && (
              <div className="bg-[#fdf2f2] text-[#dc2626] text-[12px] font-black px-3 py-1.5 flex items-center justify-between border-b border-red-100">
                <span className="tracking-wide uppercase">{actualMatch.score?.statusText || actualMatch.statusText}</span>
                <span className="text-gray-500 font-semibold">{relativeSchedule || formattedDate}</span>
              </div>
            )}

            {/* Runners List with Feature 1: Profit/Loss in Green/Red under each Team */}
            <div className="relative flex flex-col">
              {actualMatch.marketStatus === 'SUSPENDED' && !runners.some(r => r.back !== '-' && Number(r.back) > 0) && !isCompleted && (
                <div className="absolute inset-0 bg-white/60 backdrop-blur-[1px] z-10 flex items-center justify-center">
                  <div className="bg-[#1c3246] text-white px-6 py-2 rounded-full font-black text-xs tracking-widest shadow-2xl animate-pulse">
                    MARKET SUSPENDED
                  </div>
                </div>
              )}
              {runners.map((runner, ridx) => {
                const isWinner = isRunnerWinner(runner.name);
                const backLadder = runner.backOdds || [];
                const layLadder = runner.layOdds || [];
                return (
                  <div
                    key={ridx}
                    className={`flex items-stretch border-b border-gray-100 last:border-0 transition-colors ${isWinner ? 'bg-[#bef264]' : 'bg-white hover:bg-gray-50'
                      }`}
                  >
                    <div className={`flex-1 flex flex-col justify-center px-3 py-2.5 min-w-[90px] ${isWinner ? 'bg-[#bef264]' : ''}`}>
                      <div className="font-bold text-[#1c3246] text-[13px] leading-tight flex items-center gap-1.5">
                        <span>{runner.name}</span>
                      </div>
                      {/* Feature 1: Accurate Profit/Loss in green/red directly under team name */}
                      {renderRunnerExposure(runner.name, 'match_odds')}
                    </div>
                    {isCompleted ? (
                      <div className="flex w-32 sm:w-[336px] shrink-0">
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#dcecfd] border-r border-white/40"></div>
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#fbe2e8]"></div>
                      </div>
                    ) : (
                      <div className="flex shrink-0">
                        {Array.from({ length: 3 }).map((_, slotIdx) => {
                          const odd = backLadder[2 - slotIdx];
                          const isMain = slotIdx === 2;
                          const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                          if (!odd) {
                            return (
                              <div key={`mo-b-${slotIdx}`} className={`${mobileVis} border-r border-white/40 ${isMain ? 'bg-[#bbd9f9]/40' : 'bg-[#bbd9f9]/25'}`}></div>
                            );
                          }
                          return (
                            <button
                              key={`mo-b-${slotIdx}`}
                              disabled={actualMatch.marketStatus === 'SUSPENDED' && !Number(odd.price)}
                              onClick={() => onSelectOutcome(runner.name, odd.price, 'back', actualMatch.status === 'live', 'match_odds')}
                              className={`${mobileVis} flex-col items-center justify-center py-2 active:scale-95 transition-all border-r border-white/40 disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden cursor-pointer ${isMain && runner.flash?.back ? 'bg-[#5d99d6]' : (isMain ? 'bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4]' : 'bg-[#bbd9f9] hover:bg-[#a5d3f8]')}`}
                            >
                              <span className={`text-[14px] font-black leading-none z-10 transition-colors ${isMain && runner.flash?.back ? 'text-white' : 'text-[#1c3246]'}`}>{odd.price}</span>
                              <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${isMain && runner.flash?.back ? 'text-white/80' : 'text-gray-600'}`}>{odd.volume}</span>
                            </button>
                          );
                        })}
                        {Array.from({ length: 3 }).map((_, slotIdx) => {
                          const odd = layLadder[slotIdx];
                          const isMain = slotIdx === 0;
                          const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                          if (!odd) {
                            return (
                              <div key={`mo-l-${slotIdx}`} className={`${mobileVis} border-r border-white/40 last:border-r-0 ${isMain ? 'bg-[#f8c9d4]/40' : 'bg-[#f8c9d4]/25'}`}></div>
                            );
                          }
                          return (
                            <button
                              key={`mo-l-${slotIdx}`}
                              disabled={actualMatch.marketStatus === 'SUSPENDED' && !Number(odd.price)}
                              onClick={() => onSelectOutcome(runner.name, odd.price, 'lay', actualMatch.status === 'live', 'match_odds')}
                              className={`${mobileVis} flex-col items-center justify-center py-2 active:scale-95 transition-all border-r border-white/40 last:border-r-0 disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden cursor-pointer ${isMain && runner.flash?.lay ? 'bg-[#d65d7a]' : (isMain ? 'bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8]' : 'bg-[#f8c9d4] hover:bg-[#f9b6c6]')}`}
                            >
                              <span className={`text-[14px] font-black leading-none z-10 transition-colors ${isMain && runner.flash?.lay ? 'text-white' : 'text-[#1c3246]'}`}>{odd.price}</span>
                              <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${isMain && runner.flash?.lay ? 'text-white/80' : 'text-gray-600'}`}>{odd.volume}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
              {isStumps && (
                <div className="px-3 py-2 text-xs font-bold text-red-600 bg-white border-t border-gray-200 uppercase tracking-wide">
                  {actualMatch.score?.statusText || actualMatch.statusText || 'Play Paused — Betting Suspended'}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 2.5. BOOKMAKER MARKET SECTION (Image 1 BPExch representation) */}
      {(activeTab === 'ALL' || activeTab === 'Bookmaker') && (
        <div className="order-2 flex flex-col px-2 mb-2">
          <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
            {/* Header */}
            <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
              <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                <div className={`w-4 h-4 sm:w-5 sm:h-5 ${isCompleted ? 'bg-purple-600' : 'bg-[#00c766] animate-pulse'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                  <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                </div>
                <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                  {isCompleted ? (
                    <span className="flex items-center gap-1.5 text-white truncate">
                      <span className="truncate">{matchName} - Bookmaker</span>
                      <span className="text-pink-300 font-extrabold">SUSPENDED</span>
                      <Lock size={13} className="text-white inline shrink-0" />
                    </span>
                  ) : (
                    <>
                      BOOKMAKER <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: 1M)</span>
                      <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                    </>
                  )}
                </span>
              </div>
              {!isCompleted ? (
                <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 sm:border-r sm:border-white/20">LAY</div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                </div>
              ) : (
                <div className="text-[11px] font-black tracking-widest uppercase text-emerald-200 shrink-0">
                  CLOSED
                </div>
              )}
            </div>

            {/* Completed Match Subheader matching bpexch.org */}
            {isCompleted ? (
              <div className="bg-[#f0f2f5] text-[#333333] text-[12px] font-bold px-3 py-1.5 flex items-center justify-between border-b border-gray-200">
                <span>{formattedDate} {formattedTime}</span>
                <span>Elapsed: {elapsedFormatted}</span>
              </div>
            ) : (actualMatch.score?.statusText || actualMatch.statusText) && (
              <div className="bg-[#fdf2f2] text-[#dc2626] text-[12px] font-black px-3 py-1.5 flex items-center justify-between border-b border-red-100">
                <span className="tracking-wide uppercase">{actualMatch.score?.statusText || actualMatch.statusText}</span>
                <span className="text-gray-500 font-semibold">{relativeSchedule || formattedDate}</span>
              </div>
            )}

            {/* Runners List */}
            <div className="relative flex flex-col">
              {bookmakerRunners.map((runner, bidx) => {
                const isWinner = isRunnerWinner(runner.name);
                const isRunnerSuspended = isBookmakerSuspended || (runner.back === '-' && runner.lay === '-');
                return (
                  <div
                    key={bidx}
                    className={`flex items-stretch border-b border-gray-100 last:border-0 transition-colors ${isWinner ? 'bg-[#bef264]' : 'bg-white hover:bg-gray-50'
                      }`}
                  >
                    <div className={`flex-1 flex flex-col justify-center px-3 py-2.5 ${isWinner ? 'bg-[#bef264]' : ''}`}>
                      <div className="font-bold text-[#1c3246] text-[13px] leading-tight flex items-center gap-1.5">
                        <span>{runner.name}</span>
                      </div>
                      {renderRunnerExposure(`${runner.name}_bm`, 'bookmaker')}
                    </div>
                    {isCompleted ? (
                      <div className="flex w-32 sm:w-[336px] shrink-0">
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#dcecfd] border-r border-white/40"></div>
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#fbe2e8]"></div>
                      </div>
                    ) : isRunnerSuspended ? (
                      <div className="flex w-32 sm:w-[336px] shrink-0 items-center justify-center bg-gray-100 border border-gray-200">
                        <span className="text-[#dc2626] font-black text-[11px] tracking-wider uppercase">SUSPENDED</span>
                      </div>
                    ) : (
                      <div className="flex shrink-0">
                        <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                        <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                        <button
                          disabled={runner.back === '-'}
                          onClick={() => onSelectOutcome(runner.name, runner.back, 'back', actualMatch.status === 'live', 'bookmaker')}
                          className={`w-16 sm:w-14 flex flex-col items-center justify-center py-2 active:scale-95 transition-all border-r border-white/40 disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden cursor-pointer ${runner.flash?.back ? 'bg-[#5d99d6]' : 'bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4]'}`}
                        >
                          <span className={`text-[14px] sm:text-[15px] font-black leading-none z-10 transition-colors ${runner.flash?.back ? 'text-white' : 'text-[#1c3246]'}`}>{runner.back}</span>
                          <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${runner.flash?.back ? 'text-white/80' : 'text-gray-600'}`}>{runner.backVol}</span>
                        </button>
                        <button
                          disabled={runner.lay === '-'}
                          onClick={() => onSelectOutcome(runner.name, runner.lay, 'lay', actualMatch.status === 'live', 'bookmaker')}
                          className={`w-16 sm:w-14 flex flex-col items-center justify-center py-2 active:scale-95 transition-all sm:border-r sm:border-white/40 disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden cursor-pointer ${runner.flash?.lay ? 'bg-[#d65d7a]' : 'bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8]'}`}
                        >
                          <span className={`text-[14px] sm:text-[15px] font-black leading-none z-10 transition-colors ${runner.flash?.lay ? 'text-white' : 'text-[#1c3246]'}`}>{runner.lay}</span>
                          <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${runner.flash?.lay ? 'text-white/80' : 'text-gray-600'}`}>{runner.layVol}</span>
                        </button>
                        <div className="hidden sm:block w-14 border-r border-white/40 bg-[#f8c9d4]/25"></div>
                        <div className="hidden sm:block w-14 bg-[#f8c9d4]/25"></div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 3. TOSS MARKET SECTION - Automatically removed when toss result is declared/settled */}
      {isTossVisible && (activeTab === 'ALL' || activeTab === 'Toss') && (
        <div className="order-2 flex flex-col px-2 mb-2 animate-in fade-in duration-300">
          {/* Live Toss Settlement Banner with Auto-Removal Countdown */}
          {tossLiveNotification && (
            <div className="bg-gradient-to-r from-emerald-600 via-emerald-700 to-teal-800 text-white p-3.5 rounded-sm shadow-md mb-2 flex items-center justify-between animate-in zoom-in-95 duration-200 border border-emerald-400/30">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center shrink-0">
                  <Trophy size={18} className="text-yellow-300 animate-bounce" />
                </div>
                <div>
                  <div className="text-xs font-black uppercase tracking-wider flex items-center gap-1.5">
                    <span>Toss Result Declared:</span>
                    <span className="text-yellow-300 font-black">{tossLiveNotification.winner}</span>
                  </div>
                  <div className="text-[11px] text-emerald-100 font-medium">
                    Toss settled! Market will auto-hide in {tossHideCountdown || 20} min
                  </div>
                </div>
              </div>
              <button
                onClick={() => {
                  setTossAutoRemoved(true);
                  setTossLiveNotification(null);
                  if (activeTab === 'Toss') setActiveTab('ALL');
                }}
                className="bg-white/20 hover:bg-white/30 text-white text-[10px] font-black uppercase px-2.5 py-1 rounded transition-colors cursor-pointer shrink-0"
              >
                Hide Now
              </button>
            </div>
          )}
          <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
            <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-3">
              <div className="flex items-center gap-2.5">
                <div className={`w-5 h-5 ${isTossClosed ? 'bg-purple-600' : 'bg-[#00c766] animate-pulse'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                  <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                </div>
                <span className="text-[13px] font-black uppercase tracking-wider flex items-center gap-1.5">
                  TOSS MARKET <span className="text-white/80 font-bold ml-1 text-[11px]">(MaxBet: 2M)</span>
                  <Info size={14} className="text-white/70 ml-1 inline cursor-pointer" />
                </span>
              </div>
              {!isTossClosed ? (
                <div className="flex items-center gap-6 text-[11px] font-black tracking-widest uppercase">
                  <div className="w-14 text-center border-b-2 border-[#bbd9f9]">BACK</div>
                  <div className="w-14 text-center border-b-2 border-[#f8c9d4]">LAY</div>
                </div>
              ) : (
                <div className="text-[11px] font-black tracking-widest uppercase text-emerald-200">
                  CLOSED
                </div>
              )}
            </div>

            {/* Admin Quick Declare Toss Winner Bar */}
            {isAdmin && !actualMatch.tossWinner && (
              <div className="bg-[#243f55] text-white px-3 py-2 flex flex-wrap items-center justify-between gap-2 border-b border-gray-200">
                <span className="flex items-center gap-1.5 text-yellow-400 text-xs font-black">
                  <Trophy size={14} /> Admin Declare Toss Winner:
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => handleDeclareTossWinner(actualMatch.teamA)}
                    className="bg-[#009866] hover:bg-[#007f55] text-white px-2.5 py-1 rounded text-[11px] font-black uppercase shadow-sm cursor-pointer"
                  >
                    {actualMatch.teamA}
                  </button>
                  <button
                    onClick={() => handleDeclareTossWinner(actualMatch.teamB)}
                    className="bg-[#009866] hover:bg-[#007f55] text-white px-2.5 py-1 rounded text-[11px] font-black uppercase shadow-sm cursor-pointer"
                  >
                    {actualMatch.teamB}
                  </button>
                  <button
                    onClick={() => handleDeclareTossWinner('REFUND')}
                    className="bg-gray-600 hover:bg-gray-500 text-white px-2 py-1 rounded text-[11px] font-black uppercase shadow-sm cursor-pointer"
                  >
                    Refund
                  </button>
                </div>
              </div>
            )}

            {/* Toss Result Banner (if already settled) — shows countdown to auto-hide */}
            {actualMatch.tossWinner ? (
              <div className="bg-[#ecfdf5] border-b border-emerald-200 px-4 py-3 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Trophy size={16} className="text-[#009866]" />
                  <span className="text-xs font-black text-[#065f46] uppercase">
                    Toss Winner: {actualMatch.tossWinner}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {tossHideCountdown !== null && (
                    <span className="text-[9px] font-bold text-gray-500">
                      Auto-hide in {tossHideCountdown}m
                    </span>
                  )}
                  <span className="bg-[#009866] text-white text-[10px] font-black px-2.5 py-0.5 rounded-full uppercase">
                    Settled
                  </span>
                </div>
              </div>
            ) : isTossClosed ? (
              <div className="bg-[#f0f2f5] border-b border-gray-200 px-4 py-2.5 flex items-center justify-between text-[#333333] text-[12px] font-bold">
                <div className="flex items-center gap-1.5 text-gray-700">
                  <Lock size={13} className="text-gray-500" />
                  <span>TOSS COMPLETED (Match in-play, betting closed)</span>
                </div>
                <span className="bg-gray-200 text-gray-700 text-[10px] font-black px-2 py-0.5 rounded uppercase">
                  Closed
                </span>
              </div>
            ) : null}

            <div className="relative flex flex-col">
              {actualMatch.tossMarketStatus === 'SUSPENDED' && !isTossClosed && (
                <div className="absolute inset-0 bg-white/70 backdrop-blur-[1px] z-10 flex items-center justify-center">
                  <div className="bg-[#1c3246] text-white px-6 py-2 rounded-full font-black text-xs tracking-widest shadow-2xl animate-pulse">
                    TOSS MARKET SUSPENDED
                  </div>
                </div>
              )}
              {tossRunners.map((runner, ridx) => {
                const isTossWinner = Boolean(
                  actualMatch.tossWinner &&
                  actualMatch.tossWinner !== 'REFUND' &&
                  (
                    (runner.team && (actualMatch.tossWinner.toLowerCase().includes(runner.team.toLowerCase()) || runner.team.toLowerCase().includes(actualMatch.tossWinner.toLowerCase()))) ||
                    runner.name.toLowerCase().includes(actualMatch.tossWinner.toLowerCase())
                  )
                );
                return (
                  <div
                    key={ridx}
                    className={`flex items-stretch border-b border-gray-100 last:border-0 transition-colors ${isTossWinner ? 'bg-[#bef264]' : 'bg-white hover:bg-gray-50'
                      }`}
                  >
                    <div className={`flex-1 flex flex-col justify-center px-3 py-2.5 ${isTossWinner ? 'bg-[#bef264]' : ''}`}>
                      <div className="font-bold text-[#1c3246] text-[13px] leading-tight flex items-center gap-1.5">
                        <span>{runner.name}</span>
                        {isTossWinner && (
                          <span className="bg-emerald-700 text-white text-[9px] font-black px-1.5 py-0.2 rounded uppercase flex items-center gap-1">
                            <Trophy size={10} className="text-yellow-300" /> Winner
                          </span>
                        )}
                      </div>
                      {renderRunnerExposure(runner.name, 'toss')}
                    </div>
                    {isTossClosed ? (
                      <div className="flex w-32 shrink-0">
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#dcecfd] border-r border-white/40 min-h-[46px]">
                        </div>
                        <div className="flex-1 flex flex-col items-center justify-center py-2 bg-[#fbe2e8] min-h-[46px]">
                        </div>
                      </div>
                    ) : (
                      <div className="flex w-32 shrink-0">
                        <button
                          disabled={isTossClosed || runner.back === '-'}
                          onClick={() => onSelectOutcome(runner.name, runner.back, 'back', actualMatch.status === 'live', 'toss')}
                          className={`flex-1 flex flex-col items-center justify-center py-2 active:scale-95 transition-all border-r border-white/40 disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden min-h-[46px] ${runner.flash?.back ? 'bg-[#5d99d6]' : 'bg-[#bbd9f9] hover:bg-[#a5d3f8]'}`}
                        >
                          <span className={`text-[15px] font-black leading-none z-10 transition-colors ${runner.flash?.back ? 'text-white' : 'text-[#1c3246]'}`}>{runner.back}</span>
                          <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${runner.flash?.back ? 'text-white/80' : 'text-gray-500'}`}>{runner.backVol}</span>
                        </button>
                        <button
                          disabled={isTossClosed || runner.lay === '-'}
                          onClick={() => onSelectOutcome(runner.name, runner.lay, 'lay', actualMatch.status === 'live', 'toss')}
                          className={`flex-1 flex flex-col items-center justify-center py-2 active:scale-95 transition-all disabled:opacity-50 disabled:pointer-events-none relative overflow-hidden min-h-[46px] ${runner.flash?.lay ? 'bg-[#d65d7a]' : 'bg-[#f8c9d4] hover:bg-[#f9b6c6]'}`}
                        >
                          <span className={`text-[15px] font-black leading-none z-10 transition-colors ${runner.flash?.lay ? 'text-white' : 'text-[#1c3246]'}`}>{runner.lay}</span>
                          <span className={`text-[9px] font-bold mt-1 z-10 transition-colors ${runner.flash?.lay ? 'text-white/80' : 'text-gray-500'}`}>{runner.layVol}</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 3.5. BETFAIR FANCY MARKET SECTION — Rendered when available from Oddspapi Betfair live feed or selected via tab */}
      {(activeTab === 'BetFair-Fancy' || (activeTab === 'ALL' && betfairFancyMarkets.length > 0)) && actualMatch.status !== 'completed' && (() => {
        const hasOpenBfFancy = betfairFancyMarkets.some(f => f.status === 'OPEN');
        return (
          <div className="order-2 flex flex-col px-2 mb-2">
            <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
              <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
                <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                  <div className={`w-4 h-4 sm:w-5 sm:h-5 ${hasOpenBfFancy ? 'bg-[#00c766] animate-pulse' : 'bg-gray-400'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                    <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                  </div>
                  <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                    BETFAIR FANCY <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: 2M)</span>
                    <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                  </span>
                </div>
                <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                  <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                  <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1">LAY</div>
                </div>
              </div>

              {betfairFancyMarkets.length === 0 ? (
                <div className="py-5 px-4 text-center text-xs font-bold text-gray-500">
                  Betfair Fancy line markets are not currently open for this match.
                </div>
              ) : (
                <div className="divide-y divide-gray-100">
                  {betfairFancyMarkets.map((bf, bfIdx) => {
                    const isSuspended = bf.status === 'SUSPENDED';
                    const backOdds = bf.backOdds || [];
                    const layOdds = bf.layOdds || [];
                    return (
                      <div key={bfIdx} className="relative flex items-stretch justify-between hover:bg-gray-50 transition-colors">
                        <div className="flex flex-col justify-center flex-1 min-w-[90px] px-3 py-2 pr-2">
                          <span className="font-bold text-[#1c3246] text-[13px] leading-tight">{bf.name}</span>
                          {renderFancyExposure(bf.name) || (
                            <span className="text-[11px] font-black text-[#00c766] hover:underline cursor-pointer mt-0.5">Book</span>
                          )}
                        </div>
                        {isSuspended ? (
                          <div className="flex shrink-0 w-32 sm:w-[336px] items-center justify-center py-2 bg-gray-50/70">
                            <span className="text-[#dc2626] font-black text-[12px] tracking-wider">SUSPENDED</span>
                          </div>
                        ) : (
                          <div className="flex shrink-0">
                            {Array.from({ length: 3 }).map((_, slotIdx) => {
                              const odd = backOdds[2 - slotIdx];
                              const isMain = slotIdx === 2;
                              const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                              if (!odd) {
                                return (
                                  <div key={`bf-b-${slotIdx}`} className={`${mobileVis} border-r border-white/40 ${isMain ? 'bg-[#bbd9f9]/40' : 'bg-[#bbd9f9]/25'}`}></div>
                                );
                              }
                              return (
                                <button
                                  key={`bf-b-${slotIdx}`}
                                  onClick={() => onSelectOutcome(bf.name, odd.price, 'back', actualMatch.status === 'live', 'betfair_fancy')}
                                  className={`${mobileVis} flex-col items-center justify-center py-1.5 active:scale-95 transition-all border-r border-white/40 cursor-pointer ${isMain ? 'bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4]' : 'bg-[#bbd9f9] hover:bg-[#a5d3f8]'}`}
                                >
                                  <span className="text-[14px] font-black leading-none text-[#1c3246]">{odd.price}</span>
                                  <span className="text-[9px] font-bold mt-1 text-gray-600">{odd.volume || '100'}</span>
                                </button>
                              );
                            })}
                            {Array.from({ length: 3 }).map((_, slotIdx) => {
                              const odd = layOdds[slotIdx];
                              const isMain = slotIdx === 0;
                              const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                              if (!odd) {
                                return (
                                  <div key={`bf-l-${slotIdx}`} className={`${mobileVis} border-r border-white/40 last:border-r-0 ${isMain ? 'bg-[#f8c9d4]/40' : 'bg-[#f8c9d4]/25'}`}></div>
                                );
                              }
                              return (
                                <button
                                  key={`bf-l-${slotIdx}`}
                                  onClick={() => onSelectOutcome(bf.name, odd.price, 'lay', actualMatch.status === 'live', 'betfair_fancy')}
                                  className={`${mobileVis} flex-col items-center justify-center py-1.5 active:scale-95 transition-all border-r border-white/40 last:border-r-0 cursor-pointer ${isMain ? 'bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8]' : 'bg-[#f8c9d4] hover:bg-[#f9b6c6]'}`}
                                >
                                  <span className="text-[14px] font-black leading-none text-[#1c3246]">{odd.price}</span>
                                  <span className="text-[9px] font-bold mt-1 text-gray-600">{odd.volume || '100'}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* 4. FANCY 2 MARKET SECTION */}
      {(activeTab === 'ALL' || activeTab === 'Fancy-2') && actualMatch.status !== 'completed' && actualMatch.fancyMarkets && actualMatch.fancyMarkets.length > 0 && (() => {
        const hasOpenFancy = (actualMatch.fancyMarkets || []).some(f => f.status === 'OPEN');
        return (
          <div className="order-2 flex flex-col px-2 mb-2">
            <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
              <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
                <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                  <div className={`w-4 h-4 sm:w-5 sm:h-5 ${hasOpenFancy ? 'bg-[#00c766] animate-pulse' : 'bg-gray-400'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                    <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                  </div>
                  <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                    FANCY 2 <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: 2M)</span>
                    <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                  </span>
                </div>
                <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 sm:border-r sm:border-white/20">LAY</div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                </div>
              </div>

              <div className="divide-y divide-gray-100">
                {actualMatch.fancyMarkets.map((fancy, fIdx) => {
                  const isSuspended = fancy.status === 'SUSPENDED';
                  return (
                    <div key={fIdx} className="relative flex items-center justify-between px-3 py-2 hover:bg-gray-50 transition-colors">
                      <div className="flex flex-col flex-1 min-w-0 pr-2">
                        <span className="font-bold text-[#1c3246] text-[13px] leading-tight">{fancy.name}</span>
                        {renderFancyExposure(fancy.name) || (
                          <span className="text-[11px] font-black text-[#00c766] hover:underline cursor-pointer mt-0.5">Book</span>
                        )}
                      </div>
                      {isSuspended ? (
                        <div className="flex shrink-0 w-32 sm:w-[336px] items-center justify-center py-2 bg-gray-50/50">
                          <span className="text-[#dc2626] font-black text-[12px] tracking-wider">SUSPENDED</span>
                        </div>
                      ) : (
                        <div className="flex shrink-0">
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                          <button
                            disabled={!fancy.backPrice}
                            onClick={() => onSelectOutcome(fancy.name, fancy.backPrice || 1.95, 'back', actualMatch.status === 'live', 'fancy')}
                            className="w-16 sm:w-14 flex flex-col items-center justify-center py-1.5 bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4] active:scale-95 transition-all border-r border-white/40 cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{fancy.backPrice ?? '-'}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{fancy.backVol || '100'}</span>
                          </button>
                          <button
                            disabled={!fancy.layPrice}
                            onClick={() => onSelectOutcome(fancy.name, fancy.layPrice || 1.95, 'lay', actualMatch.status === 'live', 'fancy')}
                            className="w-16 sm:w-14 flex flex-col items-center justify-center py-1.5 bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8] active:scale-95 transition-all sm:border-r sm:border-white/40 cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{fancy.layPrice ?? '-'}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{fancy.layVol || '100'}</span>
                          </button>
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#f8c9d4]/25"></div>
                          <div className="hidden sm:block w-14 bg-[#f8c9d4]/25"></div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* 5. TIED MATCH (OTHERS) MARKET SECTION — Directly after Fancy 2 matching screenshot order */}
      {(activeTab === 'ALL' || activeTab === 'Others') && actualMatch.status !== 'completed' && !isTestMatch && tiedMatchData && (
        <div className="order-2 flex flex-col px-2 mb-2">
          <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
            <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
              <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                <div className="w-4 h-4 sm:w-5 sm:h-5 bg-[#00c766] rounded-full flex items-center justify-center shrink-0 shadow-sm animate-pulse">
                  <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                </div>
                <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                  {tiedMatchData.name || 'TIED MATCH'} <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: {tiedMatchData.maxBet >= 1000000 ? `${(tiedMatchData.maxBet / 1000000).toFixed(0)}M` : `${(tiedMatchData.maxBet / 1000).toFixed(0)}K`})</span>
                  <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                </span>
              </div>
              <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                <div className="w-16 sm:w-[168px] text-center bg-[#1c3246] text-white py-1">LAY</div>
              </div>
            </div>

            <div className="relative divide-y divide-gray-100">
              {tiedMatchData.status === 'SUSPENDED' && (
                <div className="absolute inset-0 bg-white/60 backdrop-blur-[1px] z-10 flex items-center justify-center">
                  <div className="bg-[#1c3246] text-white px-6 py-2 rounded-full font-black text-xs tracking-widest shadow-2xl animate-pulse">
                    MARKET SUSPENDED
                  </div>
                </div>
              )}
              {(tiedMatchData.runners || []).map((runner, rIdx) => {
                const backOdds = runner.backOdds || [];
                const layOdds = runner.layOdds || [];

                return (
                  <div key={rIdx} className="flex items-stretch hover:bg-gray-50 transition-colors">
                    <div className="flex-1 flex flex-col justify-center px-3 py-2.5 min-w-[90px]">
                      <span className="font-bold text-[#1c3246] text-[14px]">{runner.name}</span>
                      {renderRunnerExposure(`tied_${runner.name.toLowerCase()}`, 'tied_match')}
                    </div>
                    <div className="flex shrink-0">
                      {Array.from({ length: 3 }).map((_, slotIdx) => {
                        const odd = backOdds[2 - slotIdx];
                        const isMain = slotIdx === 2;
                        const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                        if (!odd) {
                          return (
                            <div key={`b-empty-${slotIdx}`} className={`${mobileVis} border-r border-white/40 ${isMain ? 'bg-[#bbd9f9]/40' : 'bg-[#bbd9f9]/25'}`}></div>
                          );
                        }
                        return (
                          <button
                            key={`back-${slotIdx}`}
                            disabled={tiedMatchData.status === 'SUSPENDED'}
                            onClick={() => onSelectOutcome(`${tiedMatchData.name} - ${runner.name}`, odd.price, 'back', actualMatch.status === 'live', 'tied_match')}
                            className={`${mobileVis} flex-col items-center justify-center py-1.5 active:scale-95 transition-all border-r border-white/40 cursor-pointer disabled:opacity-50 disabled:pointer-events-none ${isMain ? 'bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4]' : 'bg-[#bbd9f9] hover:bg-[#a5d3f8]'}`}
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{odd.price}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{odd.volume}</span>
                          </button>
                        );
                      })}
                      {Array.from({ length: 3 }).map((_, slotIdx) => {
                        const odd = layOdds[slotIdx];
                        const isMain = slotIdx === 0;
                        const mobileVis = isMain ? 'w-16 sm:w-14 flex' : 'hidden sm:flex sm:w-14';
                        if (!odd) {
                          return (
                            <div key={`l-empty-${slotIdx}`} className={`${mobileVis} border-r border-white/40 last:border-r-0 ${isMain ? 'bg-[#f8c9d4]/40' : 'bg-[#f8c9d4]/25'}`}></div>
                          );
                        }
                        return (
                          <button
                            key={`lay-${slotIdx}`}
                            disabled={tiedMatchData.status === 'SUSPENDED'}
                            onClick={() => onSelectOutcome(`${tiedMatchData.name} - ${runner.name}`, odd.price, 'lay', actualMatch.status === 'live', 'tied_match')}
                            className={`${mobileVis} flex-col items-center justify-center py-1.5 active:scale-95 transition-all border-r border-white/40 last:border-r-0 cursor-pointer disabled:opacity-50 disabled:pointer-events-none ${isMain ? 'bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8]' : 'bg-[#f8c9d4] hover:bg-[#f9b6c6]'}`}
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{odd.price}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{odd.volume}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 6. FIGURE MARKET SECTION (0-9 Digit Grid — universal rate 8.85, never suspended) */}
      {(activeTab === 'ALL' || activeTab === 'Figure') && actualMatch.status !== 'completed' && actualMatch.figureMarkets && actualMatch.figureMarkets.length > 0 && (
        actualMatch.figureMarkets.map((figureMarket, fmIdx) => {
          return (
            <div key={fmIdx} className="order-2 flex flex-col px-2 mb-2">
              <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
                <div className="bg-[#5d7d9a] text-white h-10 flex items-center px-3">
                  <div className="flex items-center gap-2.5">
                    <div className="w-5 h-5 bg-[#00c766] animate-pulse rounded-full flex items-center justify-center shrink-0 shadow-sm">
                      <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                    </div>
                    <span className="text-[13px] font-black uppercase tracking-wider flex items-center gap-1.5">
                      {figureMarket.name} <span className="text-white/80 font-bold ml-1 text-[11px]">(MaxBet: {figureMarket.maxBet >= 1000000 ? `${(figureMarket.maxBet / 1000000).toFixed(0)}M` : `${(figureMarket.maxBet / 1000).toFixed(0)}K`})</span>
                      <Info size={14} className="text-white/70 ml-1 inline cursor-pointer" />
                    </span>
                  </div>
                </div>

                {/* Digit Grid - 5 per row */}
                <div className="relative p-4 bg-white">
                  {/* Row 1: Digits 0-4 */}
                  <div className="flex justify-center -space-x-[1px] mb-1.5">
                    {(figureMarket.digits || []).filter(d => d.digit >= 0 && d.digit <= 4).map((d) => (
                      <button
                        key={d.digit}
                        onClick={() => onSelectOutcome(`${figureMarket.name} - Digit ${d.digit}`, 8.85, 'back', actualMatch.status === 'live', 'figure')}
                        className="w-12 sm:w-14 border border-black cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-xs overflow-hidden"
                      >
                        <div className="h-8 bg-[#bfe2f7] border-b border-black flex items-center justify-center text-[16px] font-black text-black">
                          {d.digit}
                        </div>
                        <div className="h-6 bg-white flex items-center justify-center text-[12px] font-black text-[#1c3246]">
                          8.85
                        </div>
                        {renderDigitExposure(figureMarket.name, d.digit)}
                      </button>
                    ))}
                  </div>
                  {/* Row 2: Digits 5-9 */}
                  <div className="flex justify-center -space-x-[1px]">
                    {(figureMarket.digits || []).filter(d => d.digit >= 5 && d.digit <= 9).map((d) => (
                      <button
                        key={d.digit}
                        onClick={() => onSelectOutcome(`${figureMarket.name} - Digit ${d.digit}`, 8.85, 'back', actualMatch.status === 'live', 'figure')}
                        className="w-12 sm:w-14 border border-black cursor-pointer hover:opacity-90 active:scale-95 transition-all shadow-xs overflow-hidden"
                      >
                        <div className="h-8 bg-[#bfe2f7] border-b border-black flex items-center justify-center text-[16px] font-black text-black">
                          {d.digit}
                        </div>
                        <div className="h-6 bg-white flex items-center justify-center text-[12px] font-black text-[#1c3246]">
                          8.85
                        </div>
                        {renderDigitExposure(figureMarket.name, d.digit)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          );
        })
      )}

      {/* 7. EVEN / ODD MARKET SECTION */}
      {(activeTab === 'ALL' || activeTab === 'Even-Odd') && actualMatch.status !== 'completed' && actualMatch.evenOddMarkets && actualMatch.evenOddMarkets.length > 0 && (() => {
        const hasOpenEvenOdd = (actualMatch.evenOddMarkets || []).some(eo => eo.status === 'OPEN');
        return (
          <div className="order-2 flex flex-col px-2 mb-2">
            <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
              <div className="bg-[#5d7d9a] text-white h-10 flex items-center justify-between px-2.5 sm:px-3 gap-2">
                <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
                  <div className={`w-4 h-4 sm:w-5 sm:h-5 ${hasOpenEvenOdd ? 'bg-[#00c766] animate-pulse' : 'bg-gray-400'} rounded-full flex items-center justify-center shrink-0 shadow-sm`}>
                    <div className="w-1.5 h-1.5 bg-white rounded-full"></div>
                  </div>
                  <span className="text-[11px] sm:text-[13px] font-black uppercase tracking-wider flex items-center gap-1 truncate">
                    EVEN / ODD <span className="text-white/80 font-bold ml-0.5 text-[10px] sm:text-[11px]">(MaxBet: 2M)</span>
                    <Info size={13} className="text-white/70 ml-0.5 inline cursor-pointer shrink-0" />
                  </span>
                </div>
                <div className="flex items-center shrink-0 text-[11px] font-black tracking-widest uppercase">
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 border-r border-white/20">BACK</div>
                  <div className="w-16 sm:w-14 text-center bg-[#1c3246] text-white py-1 sm:border-r sm:border-white/20">LAY</div>
                  <div className="hidden sm:block w-14"></div>
                  <div className="hidden sm:block w-14"></div>
                </div>
              </div>

              <div className="divide-y divide-gray-100">
                {actualMatch.evenOddMarkets.map((eoMarket, eoIdx) => {
                  const isSuspended = eoMarket.status === 'SUSPENDED';
                  return (
                    <div key={eoIdx} className="relative flex items-center justify-between px-3 py-2 hover:bg-gray-50 transition-colors">
                      <div className="flex flex-col flex-1 min-w-0 pr-2">
                        <span className="font-bold text-[#1c3246] text-[13px] leading-tight">{eoMarket.name}</span>
                        {renderFancyExposure(eoMarket.name) || (
                          <span className="text-[11px] font-black text-[#00c766] hover:underline cursor-pointer mt-0.5">Book</span>
                        )}
                      </div>
                      {isSuspended ? (
                        <div className="flex shrink-0 w-32 sm:w-[336px] items-center justify-center py-2 bg-gray-50/50">
                          <span className="text-[#dc2626] font-black text-[12px] tracking-wider">SUSPENDED</span>
                        </div>
                      ) : (
                        <div className="flex shrink-0">
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#bbd9f9]/25"></div>
                          <button
                            disabled={!eoMarket.backPrice}
                            onClick={() => onSelectOutcome(eoMarket.name, eoMarket.backPrice, 'back', actualMatch.status === 'live', 'even_odd')}
                            className="w-16 sm:w-14 flex flex-col items-center justify-center py-1.5 bg-[#bbd9f9] sm:bg-[#72bbef] hover:bg-[#5caae4] active:scale-95 transition-all border-r border-white/40 cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{eoMarket.backPrice ?? '-'}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{eoMarket.backVol || '98'}</span>
                          </button>
                          <button
                            disabled={!eoMarket.layPrice}
                            onClick={() => onSelectOutcome(eoMarket.name, eoMarket.layPrice, 'lay', actualMatch.status === 'live', 'even_odd')}
                            className="w-16 sm:w-14 flex flex-col items-center justify-center py-1.5 bg-[#f8c9d4] sm:bg-[#f8a9b8] hover:bg-[#f495a8] active:scale-95 transition-all sm:border-r sm:border-white/40 cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
                          >
                            <span className="text-[14px] font-black leading-none text-[#1c3246]">{eoMarket.layPrice ?? '-'}</span>
                            <span className="text-[9px] font-bold mt-1 text-gray-600">{eoMarket.layVol || '102'}</span>
                          </button>
                          <div className="hidden sm:block w-14 border-r border-white/40 bg-[#f8c9d4]/25"></div>
                          <div className="hidden sm:block w-14 bg-[#f8c9d4]/25"></div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ACTION BUTTONS: Bet Lock & User Book */}
      <div className="order-3 px-2 mb-2 flex gap-2">
        <button
          onClick={() => alert("Betting locked for this market")}
          className="flex-1 bg-[#00a884] hover:bg-[#009172] active:scale-98 text-white py-2 px-3 rounded-sm flex items-center justify-center gap-1.5 text-xs sm:text-[13px] font-bold shadow-xs transition-all cursor-pointer"
        >
          <span>Bet Lock</span>
          <ChevronDown size={14} />
        </button>
        <button
          onClick={() => setIsFullBetListOpen(true)}
          className="flex-1 bg-[#00a884] hover:bg-[#009172] active:scale-98 text-white py-2 px-3 rounded-sm flex items-center justify-center text-xs sm:text-[13px] font-bold shadow-xs transition-all cursor-pointer"
        >
          User Book
        </button>
      </div>

      {/* 4. BPEXCH TV & BROADCAST SCORE CARD (Shifted into footer right before Open Bets & Matched Bets) */}
      {(activeTab === 'ALL' || activeTab === 'Score Card') && (
        <div className="order-4 flex flex-col px-2 mt-2 mb-1">
          {/* TV & Score Card Tab Bar flush with dark broadcast scorecard */}
          <div className="grid grid-cols-2 rounded-t-sm overflow-hidden shadow-sm">
            <button
              onClick={() => setBottomTab('tv')}
              className={`py-2 text-center text-[13px] font-bold tracking-wide transition-colors cursor-pointer border-b-2 ${bottomTab === 'tv'
                ? 'bg-[#008c61] text-white border-[#00c766]'
                : 'bg-[#007a54] text-white/80 hover:text-white border-transparent'
                }`}
            >
              Tv
            </button>
            <button
              onClick={() => setBottomTab('scorecard')}
              className={`py-2 text-center text-[13px] font-bold tracking-wide transition-colors cursor-pointer border-b-2 ${bottomTab === 'scorecard'
                ? 'bg-[#569e74] text-white border-[#a7f3d0]'
                : 'bg-[#007a54] text-white/80 hover:text-white border-transparent'
                }`}
            >
              Score Card
            </button>
          </div>

          {/* TV Stream Box or Cloned Broadcast Scorecard */}
          {bottomTab === 'tv' ? (
            <div className="aspect-video bg-black flex items-center justify-center text-white font-serif text-2xl italic rounded-b-sm shadow-sm">
              Match not live
            </div>
          ) : actualMatch?.status === 'completed' ? (
            <div className="animate-in zoom-in duration-500">
              <div className="bg-[#0f172a] rounded-b-lg overflow-hidden shadow-2xl border-2 border-yellow-500/30">
                <div className="px-5 py-8 bg-gradient-to-br from-[#0f172a] via-[#1e293b] to-[#0f172a] text-white text-center relative overflow-hidden">
                  <div className="flex flex-col items-center mb-4">
                    <div className="bg-yellow-500 text-black text-[10px] font-black px-4 py-1 rounded-full mb-3 shadow-[0_0_15px_rgba(234,179,8,0.4)]">
                      MATCH COMPLETED
                    </div>
                    <h2 className="text-2xl font-black text-white tracking-tighter uppercase mb-1">
                      {actualMatch.winner === 'TIE' ? "MATCH TIED" : (actualMatch.winner === 'VOID' ? "MATCH VOIDED" : `${actualMatch.winner} WON`)}
                    </h2>
                    <div className="w-12 h-1 bg-yellow-500 rounded-full"></div>
                  </div>

                  <div className="flex items-center justify-center gap-10 mb-6">
                    <div className="flex flex-col items-center">
                      <div className={`text-3xl font-black mb-1 ${actualMatch.winner === actualMatch.teamA ? 'text-white' : 'text-gray-600'}`}>{actualMatch.score?.teamA_runs || "0/0"}</div>
                      <div className="text-[11px] text-gray-400 font-black uppercase tracking-[0.2em]">{actualMatch.teamA}</div>
                    </div>

                    <div className="flex flex-col items-center">
                      <div className="text-gray-700 font-black text-lg italic opacity-30">VS</div>
                    </div>

                    <div className="flex flex-col items-center">
                      <div className={`text-3xl font-black mb-1 ${actualMatch.winner === actualMatch.teamB ? 'text-white' : 'text-gray-600'}`}>{actualMatch.score?.teamB_runs || "0/0"}</div>
                      <div className="text-[11px] text-gray-400 font-black uppercase tracking-[0.2em]">{actualMatch.teamB}</div>
                    </div>
                  </div>

                  <div className="bg-white/5 backdrop-blur-md rounded-lg p-3 border border-white/10 max-w-sm mx-auto">
                    <p className="text-[11px] font-bold text-gray-400 leading-relaxed">
                      The match has concluded and all bets have been settled. Winning amounts have been credited to user wallets.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          ) : actualMatch?.status === 'live' ? (
            <BroadcastScorecard actualMatch={actualMatch} scoreAgeSec={scoreAgeSec} />
          ) : (
            <div className="animate-in fade-in duration-500">
              <div className="bg-[#0a102b] rounded-b-sm p-6 border border-[#1a224a] flex flex-col items-center text-center shadow-inner text-white">
                <div className="w-10 h-10 bg-white/10 rounded-full flex items-center justify-center mb-2">
                  <Clock size={20} className="text-emerald-400" strokeWidth={2.5} />
                </div>
                <h3 className="text-white font-black text-sm uppercase tracking-tight mb-1">Match Scheduled</h3>
                <p className="text-slate-300 text-[11px] font-medium max-w-[240px]">
                  Scoreboard will become live once the match starts on {formattedDate} at {formattedTime}
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 6. FEATURE 2: BPEXCH OPEN BETS & MATCHED BETS SECTIONS (Image 2) */}
      {(() => {
        const canSeeBetList = (b) => {
          if (isAdmin) return true;
          if (!sessionUsername) return false;
          return String(b?.better || '').trim().toLowerCase() === sessionUsername.trim().toLowerCase();
        };
        const scopedOpenBets = (betsData.openBets || []).filter(canSeeBetList);
        const scopedMatchedBets = (betsData.matchedBets || []).filter(canSeeBetList);
        const filteredMatchedBets = scopedMatchedBets.filter(b =>
          !betListFilter ||
          b.runner?.toLowerCase().includes(betListFilter.toLowerCase()) ||
          b.better?.toLowerCase().includes(betListFilter.toLowerCase()) ||
          b.master?.toLowerCase().includes(betListFilter.toLowerCase())
        );

        return (
          <>
            <div className="order-4 px-2 mt-3 flex flex-col gap-2">
              {/* Open Bets */}
              <CollapsibleMarketSection title={`Open Bets (${scopedOpenBets.length})`}>
                <div className="bg-gray-100 flex items-center px-3 py-2 text-[11px] font-black text-gray-500 border-b border-gray-200 uppercase tracking-tight">
                  <div className="flex-[3]">Runner</div>
                  <div className="w-14 sm:w-16 text-center">Price</div>
                  <div className="w-16 sm:w-20 text-right">Size</div>
                  <div className="w-16 sm:w-20 text-center">Better</div>
                  <div className="w-16 sm:w-20 text-right">Master</div>
                  <div className="w-10 text-right">Cancel</div>
                </div>
                {scopedOpenBets.length === 0 ? (
                  <div className="py-6 bg-white flex items-center justify-center text-[12px] text-gray-400 italic">
                    No open bets
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100 bg-white">
                    {scopedOpenBets.map((b, idx) => {
                      const betId = b.id || b._id;
                      const isOwner = sessionUsername && String(b.better || '').trim().toLowerCase() === sessionUsername.trim().toLowerCase();
                      return (
                        <div
                          key={betId || idx}
                          className={`flex items-center px-3 py-2 text-[12px] font-semibold transition-colors ${b.type === 'lay' ? 'bg-[#f8c9d4]/40 hover:bg-[#f8c9d4]/60' : 'bg-[#bbd9f9]/40 hover:bg-[#bbd9f9]/60'
                            }`}
                        >
                          <div className="flex-[3] font-bold text-[#1c3246] truncate">{b.runner}</div>
                          <div className="w-14 sm:w-16 text-center text-gray-800 font-bold">{b.price}</div>
                          <div className="w-16 sm:w-20 text-right text-gray-800 font-bold">{Number(b.size).toLocaleString()}</div>
                          <div className="w-16 sm:w-20 text-center text-gray-700 truncate">{b.better}</div>
                          <div className="w-16 sm:w-20 text-right text-gray-700 truncate">{b.master}</div>
                          <div className="w-10 flex justify-end">
                            {isOwner && betId && (
                              <button
                                type="button"
                                onClick={() => handleCancelOpenBet(betId)}
                                disabled={cancellingBetId === betId}
                                className="text-red-600 hover:text-white hover:bg-red-600 border border-red-500 rounded p-1 font-bold transition-colors cursor-pointer disabled:opacity-50"
                                title="Cancel open bet"
                                aria-label="Cancel open bet"
                              >
                                {cancellingBetId === betId ? (
                                  <span className="text-[10px] leading-none">...</span>
                                ) : (
                                  <X size={13} />
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CollapsibleMarketSection>

              {/* Matched Bets with [Full Bet List] Button matching Image 2 */}
              <CollapsibleMarketSection
                title={`Matched Bets (${scopedMatchedBets.length})`}
                rightAction={
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsFullBetListOpen(true);
                    }}
                    className="bg-[#009866] hover:bg-[#007f55] text-white text-[11px] font-black uppercase px-3 py-1 rounded shadow-sm transition-all active:scale-95"
                  >
                    Full Bet List
                  </button>
                }
              >
                <div className="bg-gray-100 flex items-center px-3 py-2 text-[11px] font-black text-gray-500 border-b border-gray-200 uppercase tracking-tight">
                  <div className="flex-[3]">Runner</div>
                  <div className="w-16 text-center">Price</div>
                  <div className="w-20 text-right">Size</div>
                  <div className="w-20 text-center">Better</div>
                  <div className="w-20 text-right">Master</div>
                </div>
                {scopedMatchedBets.length === 0 ? (
                  <div className="py-6 bg-white flex items-center justify-center text-[12px] text-gray-400 italic">
                    No matched bets
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100 bg-white">
                    {scopedMatchedBets.map((b, idx) => (
                      <div
                        key={b.id || idx}
                        className={`flex items-center px-3 py-2 text-[12px] font-semibold transition-colors ${b.type === 'lay' ? 'bg-[#f8c9d4]/40 hover:bg-[#f8c9d4]/60' : 'bg-[#bbd9f9]/40 hover:bg-[#bbd9f9]/60'
                          }`}
                      >
                        <div className="flex-[3] font-bold text-[#1c3246] truncate">{b.runner}</div>
                        <div className="w-16 text-center text-gray-800 font-bold">{b.price}</div>
                        <div className="w-20 text-right text-gray-800 font-bold">{Number(b.size).toLocaleString()}</div>
                        <div className="w-20 text-center text-gray-700 truncate">{b.better}</div>
                        <div className="w-20 text-right text-gray-700 truncate">{b.master}</div>
                      </div>
                    ))}
                  </div>
                )}
              </CollapsibleMarketSection>

              {/* Related Events */}
              <CollapsibleMarketSection title="Related Events">
                <div className="p-3 bg-white text-[11px] text-gray-400 italic text-center">
                  No related events
                </div>
              </CollapsibleMarketSection>
            </div>

            {/* FOOTER: "Welcome to Exchange." matching Image 2 */}
            <div className="order-5 mt-6 border-t border-gray-200 pt-4 pb-12 px-3 text-center lg:text-left">
              <p className="text-[12px] font-bold text-gray-700 tracking-tight">Welcome to Exchange.</p>
            </div>

            {/* 8. FULL BET LIST MODAL */}
            {isFullBetListOpen && (
              <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200 font-sans">
                <div className="bg-white rounded-sm shadow-2xl max-w-4xl w-full max-h-[85vh] flex flex-col overflow-hidden border border-gray-300">
                  {/* Modal Header */}
                  <div className="bg-[#243f55] text-white px-4 py-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="text-[14px] font-black uppercase tracking-wider">
                        Matched Bets List ({scopedMatchedBets.length})
                      </span>
                    </div>
                    <button
                      onClick={() => setIsFullBetListOpen(false)}
                      className="text-white/80 hover:text-white p-1 rounded-sm transition-colors"
                    >
                      <X size={18} />
                    </button>
                  </div>

                  {/* Search filter bar */}
                  <div className="p-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-4">
                    <input
                      type="text"
                      value={betListFilter}
                      onChange={(e) => setBetListFilter(e.target.value)}
                      placeholder="Search by runner, better, or master..."
                      className="flex-1 bg-white border border-gray-300 px-3 py-1.5 rounded text-xs font-semibold text-gray-800 focus:outline-none focus:ring-1 focus:ring-[#009866]"
                    />
                    <span className="text-xs text-gray-500 font-bold">
                      Showing {filteredMatchedBets.length} of {scopedMatchedBets.length}
                    </span>
                  </div>

                  {/* Modal Table Content */}
                  <div className="overflow-x-auto flex-1 overflow-y-auto no-scrollbar">
                    <table className="w-full text-left text-[12px] border-collapse">
                      <thead className="bg-gray-100 text-gray-700 font-black uppercase tracking-wider text-[11px] sticky top-0 z-10 border-b border-gray-200">
                        <tr>
                          <th className="px-3 py-2.5">Runner</th>
                          <th className="px-3 py-2.5 text-center">Type</th>
                          <th className="px-3 py-2.5 text-center">Price</th>
                          <th className="px-3 py-2.5 text-right">Size</th>
                          <th className="px-3 py-2.5 text-center">Better</th>
                          <th className="px-3 py-2.5 text-center">Master</th>
                          <th className="px-3 py-2.5 text-right">Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {filteredMatchedBets.map((b, idx) => (
                      <tr
                        key={idx}
                        className={`transition-colors ${b.type === 'lay' ? 'bg-[#f8c9d4]/30 hover:bg-[#f8c9d4]/50' : 'bg-[#bbd9f9]/30 hover:bg-[#bbd9f9]/50'
                          }`}
                      >
                        <td className="px-3 py-2 font-bold text-[#1c3246]">{b.runner}</td>
                        <td className="px-3 py-2 text-center uppercase font-black">
                          <span className={`px-2 py-0.5 rounded text-[10px] ${b.type === 'lay' ? 'bg-[#d65d7a] text-white' : 'bg-[#5d99d6] text-white'}`}>
                            {b.type}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-center font-bold text-gray-800">{b.price}</td>
                        <td className="px-3 py-2 text-right font-black text-gray-900">{Number(b.size).toLocaleString()}</td>
                        <td className="px-3 py-2 text-center font-bold text-gray-700">{b.better}</td>
                        <td className="px-3 py-2 text-center font-bold text-gray-700">{b.master}</td>
                        <td className="px-3 py-2 text-right text-gray-500 font-mono text-[10px]">
                          {b.createdAt ? new Date(b.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-'}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>

            {/* Modal Footer */}
            <div className="p-3 bg-gray-50 border-t border-gray-200 flex justify-end">
              <button
                onClick={() => setIsFullBetListOpen(false)}
                className="bg-gray-700 hover:bg-gray-800 text-white text-xs font-black px-4 py-1.5 rounded uppercase tracking-wider"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
          </>
        );
      })()}

    </div>
  );
}

function CollapsibleMarketSection({ title, rightAction, children }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="bg-white rounded-sm shadow-sm border border-gray-300 overflow-hidden">
      <div
        onClick={() => setOpen(!open)}
        className="bg-[#243f55] text-white px-3 py-2 flex items-center justify-between cursor-pointer select-none"
      >
        <span className="text-[13px] font-bold uppercase tracking-wide">{title}</span>
        <div className="flex items-center gap-2">
          {rightAction}
          <ChevronDown size={14} className={`opacity-80 transition-transform ${open ? '' : '-rotate-90'}`} />
        </div>
      </div>
      {open && children}
    </div>
  );
}
