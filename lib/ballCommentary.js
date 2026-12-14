"use client";

const KNOWN_CLIPS = [
  "ball-chaloo",
  "no-run",
  "single",
  "double",
  "three-runs",
  "four-run",
  "five-runs",
  "six",
  "wicket",
  "wide",
  "no-ball",
  "leg-bye",
  "bye",
  "over",
  "innings-break",
  "commentary-on",
];

let speechPrimed = false;
let cachedVoices = [];
let pendingSpeakTimer = null;
let configuredBaseUrl = "";
let preloadedForBaseUrl = "";
let audioCtx = null;
let activeBufferSource = null;
let activeHtmlAudio = null;

const audioBufferCache = new Map();
const audioLoadPromises = new Map();
const htmlAudioCache = new Map();

// Module-level per-match monotonic ledger: guarantees zero duplicate announcements
// across Socket.IO, REST polls, React StrictMode, and OPEN/SUSPENDED flicker.
const matchSpokenLedger = new Map();

function normMatchKey(matchId) {
  return String(matchId || "").trim().replace(/^id/i, "").toLowerCase();
}

export function parseOversToBalls(oversVal) {
  const str = String(oversVal ?? "0").trim();
  if (!str || str === "Final") return 0;
  const parts = str.split(".");
  const whole = parseInt(parts[0], 10) || 0;
  const rem = Math.min(6, parseInt(parts[1] || "0", 10) || 0);
  return whole * 6 + rem;
}

export function getAudioClipForEvent(labelOrText) {
  const upper = String(labelOrText || "").trim().toUpperCase();
  if (!upper) return "";
  if (upper.includes("BALL CHALOO") || upper.includes("BALL CHALO") || upper === "BALL RUNNING") {
    return "ball-chaloo";
  }
  if (upper.includes("COMMENTARY ON")) return "commentary-on";
  if (upper.includes("WICKET") || upper === "OUT") return "wicket";
  if (upper.startsWith("WIDE") || upper === "WIDE BALL") return "wide";
  if (upper.startsWith("NO BALL")) return "no-ball";
  if (upper.includes("LEG BYE")) return "leg-bye";
  if (upper === "BYE" || upper.endsWith("BYES")) return "bye";
  if (upper === "NO RUN") return "no-run";
  if (upper === "SINGLE") return "single";
  if (upper === "DOUBLE") return "double";
  if (upper === "3 RUNS" || upper === "THREE RUNS") return "three-runs";
  if (upper === "FOUR RUN" || upper === "FOUR RUNS" || upper === "FOUR") return "four-run";
  if (upper === "5 RUNS" || upper === "FIVE RUNS") return "five-runs";
  if (upper === "SIX") return "six";
  if (upper === "OVER" || upper.startsWith("END OF OVER") || upper.includes("OVER COMPLETE")) return "over";
  if (upper === "INNINGS BREAK") return "innings-break";
  return "";
}

function getOrCreateAudioContext() {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

async function fetchAndDecodeClip(clipName, baseUrl) {
  if (!clipName || !baseUrl || audioBufferCache.has(clipName)) return;
  if (audioLoadPromises.has(clipName)) return audioLoadPromises.get(clipName);

  const url = `${baseUrl}/api/audio/commentary/${clipName}.mp3`;
  const task = (async () => {
    try {
      if (typeof Audio !== "undefined" && !htmlAudioCache.has(clipName)) {
        const el = new Audio(url);
        el.preload = "auto";
        el.crossOrigin = "anonymous";
        htmlAudioCache.set(clipName, el);
      }

      const ctx = getOrCreateAudioContext();
      if (!ctx || typeof fetch !== "function") return;
      const res = await fetch(url, { mode: "cors" });
      if (!res.ok) return;
      const arrBuf = await res.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arrBuf);
      audioBufferCache.set(clipName, decoded);
    } catch {
      // Fall back cleanly to HTMLAudio / SpeechSynthesis if fetch fails
    } finally {
      audioLoadPromises.delete(clipName);
    }
  })();

  audioLoadPromises.set(clipName, task);
  return task;
}

export function preloadCommentaryAudio(apiBaseUrl) {
  if (typeof window === "undefined") return;
  const clean = String(apiBaseUrl || "").trim().replace(/\/+$/, "");
  if (clean) {
    configuredBaseUrl = clean;
  }
  const baseUrl = configuredBaseUrl;
  if (!baseUrl || preloadedForBaseUrl === baseUrl) return;
  preloadedForBaseUrl = baseUrl;

  for (const clip of KNOWN_CLIPS) {
    fetchAndDecodeClip(clip, baseUrl);
  }
}

function loadVoices() {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
  try {
    const list = window.speechSynthesis.getVoices();
    if (Array.isArray(list) && list.length > 0) {
      cachedVoices = list;
    }
  } catch {}
  return cachedVoices;
}

if (typeof window !== "undefined" && "speechSynthesis" in window) {
  loadVoices();
  try {
    window.speechSynthesis.addEventListener?.("voiceschanged", loadVoices);
  } catch {}
}

/**
 * Rank available SpeechSynthesis voices to strongly prefer a natural male human voice
 * as fallback when pre-generated neural male MP3 buffers are unavailable.
 */
export function selectMaleHumanVoice(voices = []) {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const femaleOrRoboticRe = /\b(zira|heera|hazel|susan|aria|jenny|sonia|libby|neerja|natasha|clara|samantha|victoria|karen|tessa|moira|fiona|veena|lekha|female|woman|girl|espeak|festival)\b/i;
  const naturalOnlineMaleRe = /(prabhat|ryan|guy|andrew|brian|christopher|eric|roger|william|mitchell|connor|liam|thomas|steffan).*natural|natural.*(male|prabhat|ryan|guy)|google uk english male/i;
  const namedMaleRe = /\b(prabhat|rishi|daniel|arthur|oliver|george|ryan|guy|andrew|brian|connor|liam|david|mark|james|alex|tom|aaron|nathan|chris|peter|male)\b/i;

  let bestVoice = null;
  let bestScore = -Infinity;

  for (const v of voices) {
    if (!v || !v.name) continue;
    const name = String(v.name);
    const lang = String(v.lang || "");
    if (femaleOrRoboticRe.test(name)) continue;

    let score = 0;
    if (/^en[-_](IN|GB|AU|US)$/i.test(lang)) score += 40;
    else if (/^en/i.test(lang)) score += 20;
    else score -= 50;

    if (naturalOnlineMaleRe.test(name)) score += 120;
    if (/natural|neural|online/i.test(name)) score += 45;
    if (namedMaleRe.test(name)) score += 60;
    if (/google/i.test(name)) score += 20;

    if (score > bestScore) {
      bestScore = score;
      bestVoice = v;
    }
  }

  return bestVoice;
}

/**
 * Unlock browser WebAudio + preload natural human male MP3 clips on user gesture.
 */
export function unlockBallAudio(apiBaseUrl = "") {
  if (typeof window === "undefined") return;
  try {
    speechPrimed = true;
    const ctx = getOrCreateAudioContext();
    if (ctx && ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    if (apiBaseUrl) {
      preloadCommentaryAudio(apiBaseUrl);
    }
    loadVoices();
  } catch {
    // Non-fatal in restricted environments
  }
}

function stopActiveAudio() {
  if (pendingSpeakTimer) {
    clearTimeout(pendingSpeakTimer);
    pendingSpeakTimer = null;
  }
  if (activeBufferSource) {
    try {
      activeBufferSource.stop();
      activeBufferSource.disconnect();
    } catch {}
    activeBufferSource = null;
  }
  if (activeHtmlAudio) {
    try {
      activeHtmlAudio.pause();
      activeHtmlAudio.currentTime = 0;
    } catch {}
    activeHtmlAudio = null;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
    } catch {}
  }
}

function speakWithMaleWebSpeech(speakText, tone) {
  if (typeof window === "undefined" || !speakText) return;
  if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") return;
  try {
    const synth = window.speechSynthesis;
    const voices = loadVoices();
    const chosenVoice = selectMaleHumanVoice(voices);
    const runSpeak = () => {
      try {
        const utter = new SpeechSynthesisUtterance(String(speakText));
        if (chosenVoice) {
          utter.voice = chosenVoice;
          utter.lang = chosenVoice.lang || "en-IN";
        } else {
          utter.lang = "en-IN";
        }
        utter.pitch = 0.90;
        utter.rate = tone === "out" || tone === "six" || tone === "four" ? 0.96 : 0.98;
        utter.volume = 1.0;
        speechPrimed = true;
        synth.speak(utter);
      } catch {}
    };

    if (synth.speaking || synth.pending) {
      try {
        synth.cancel();
      } catch {}
      pendingSpeakTimer = setTimeout(() => {
        pendingSpeakTimer = null;
        runSpeak();
      }, 45);
    } else {
      runSpeak();
    }
  } catch {}
}

/**
 * Speak ball-by-ball commentary using pre-generated natural human male MP3 clips
 * (0ms Web Audio buffer playback), with automatic Web Speech fallback if offline.
 */
export function speakBallCommentary(speakText, tone = "dot", options = {}) {
  if (typeof window === "undefined" || (!speakText && !options)) return;

  const optClip = typeof options === "string" ? options : (options?.audioClip || "");
  const optBaseUrl = typeof options === "object" && options?.apiBaseUrl ? String(options.apiBaseUrl).replace(/\/+$/, "") : "";
  if (optBaseUrl && !configuredBaseUrl) {
    preloadCommentaryAudio(optBaseUrl);
  }
  const baseUrl = optBaseUrl || configuredBaseUrl;
  const clipName = optClip || getAudioClipForEvent(speakText);

  try {
    stopActiveAudio();
    speechPrimed = true;

    // 1. Instant 0ms Web Audio decoded buffer playback (genuine human male studio voice)
    if (clipName) {
      const ctx = getOrCreateAudioContext();
      const buffer = audioBufferCache.get(clipName);
      if (ctx && buffer) {
        if (ctx.state === "suspended") {
          ctx.resume().catch(() => {});
        }
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        activeBufferSource = source;
        source.onended = () => {
          if (activeBufferSource === source) activeBufferSource = null;
        };
        source.start(0);
        return;
      }

      // 2. HTMLAudioElement cache playback while Web Audio buffers finish decoding
      if (baseUrl && typeof Audio !== "undefined") {
        const url = `${baseUrl}/api/audio/commentary/${clipName}.mp3`;
        let el = htmlAudioCache.get(clipName);
        if (!el) {
          el = new Audio(url);
          el.preload = "auto";
          el.crossOrigin = "anonymous";
          htmlAudioCache.set(clipName, el);
        }
        try {
          el.currentTime = 0;
        } catch {}
        activeHtmlAudio = el;
        // Kick off WebAudio decode in parallel for subsequent balls
        fetchAndDecodeClip(clipName, baseUrl);
        const playPromise = el.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {
            if (activeHtmlAudio === el) activeHtmlAudio = null;
            speakWithMaleWebSpeech(speakText, tone);
          });
        }
        return;
      }
    }

    // 3. Fallback when offline or dynamic text has no exact pre-rendered MP3 clip
    speakWithMaleWebSpeech(speakText, tone);
  } catch {
    speakWithMaleWebSpeech(speakText, tone);
  }
}

export function classifyBadgeTokenClient(tokenRaw) {
  const raw = String(tokenRaw ?? "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();

  if (upper === "W" || upper.endsWith("+W")) {
    return {
      label: "WICKET",
      speakText: upper.startsWith("WD")
        ? "Wicket on a wide ball"
        : upper.startsWith("NB")
          ? "Wicket on a no ball"
          : "Wicket",
      tone: "out",
      audioClip: "wicket",
    };
  }

  const wdMatch = upper.match(/^(\d*)WD$/);
  if (wdMatch) {
    const total = parseInt(wdMatch[1] || "1", 10) || 1;
    const extra = Math.max(0, total - 1);
    return {
      label: extra > 0 ? `WIDE + ${extra}` : "WIDE",
      speakText: extra > 0 ? `Wide ball, ${total} runs` : "Wide ball",
      tone: "extra",
      audioClip: "wide",
    };
  }

  const nbMatch = upper.match(/^(\d*)NB$/);
  if (nbMatch) {
    const total = parseInt(nbMatch[1] || "1", 10) || 1;
    const extra = Math.max(0, total - 1);
    return {
      label: extra > 0 ? `NO BALL + ${extra}` : "NO BALL",
      speakText: extra > 0 ? `No ball, ${total} runs` : "No ball",
      tone: "extra",
      audioClip: "no-ball",
    };
  }

  const lbMatch = upper.match(/^(\d*)LB$/);
  if (lbMatch) {
    const runs = parseInt(lbMatch[1] || "1", 10) || 1;
    return {
      label: runs > 1 ? `${runs} LEG BYES` : "LEG BYE",
      speakText: runs > 1 ? `${runs} leg byes` : "Leg bye",
      tone: "extra",
      audioClip: "leg-bye",
    };
  }

  const byeMatch = upper.match(/^(\d*)B$/);
  if (byeMatch) {
    const runs = parseInt(byeMatch[1] || "1", 10) || 1;
    return {
      label: runs > 1 ? `${runs} BYES` : "BYE",
      speakText: runs > 1 ? `${runs} byes` : "Bye",
      tone: "extra",
      audioClip: "bye",
    };
  }

  if (upper === "•" || upper === "." || upper === "0") {
    return { label: "NO RUN", speakText: "No run", tone: "dot", audioClip: "no-run" };
  }
  if (upper === "1") return { label: "SINGLE", speakText: "Single", tone: "runs", audioClip: "single" };
  if (upper === "2") return { label: "DOUBLE", speakText: "Double", tone: "runs", audioClip: "double" };
  if (upper === "3") return { label: "3 RUNS", speakText: "Three runs", tone: "runs", audioClip: "three-runs" };
  if (upper === "4") return { label: "FOUR RUN", speakText: "Four runs", tone: "four", audioClip: "four-run" };
  if (upper === "5") return { label: "5 RUNS", speakText: "Five runs", tone: "runs", audioClip: "five-runs" };
  if (upper === "6") return { label: "SIX", speakText: "Six", tone: "six", audioClip: "six" };

  const num = Number(raw);
  if (Number.isFinite(num) && num >= 0) {
    if (num === 0) return { label: "NO RUN", speakText: "No run", tone: "dot", audioClip: "no-run" };
    if (num === 1) return { label: "SINGLE", speakText: "Single", tone: "runs", audioClip: "single" };
    if (num === 2) return { label: "DOUBLE", speakText: "Double", tone: "runs", audioClip: "double" };
    if (num === 3) return { label: "3 RUNS", speakText: "Three runs", tone: "runs", audioClip: "three-runs" };
    if (num === 4) return { label: "FOUR RUN", speakText: "Four runs", tone: "four", audioClip: "four-run" };
    if (num === 5) return { label: "5 RUNS", speakText: "Five runs", tone: "runs", audioClip: "five-runs" };
    if (num === 6) return { label: "SIX", speakText: "Six", tone: "six", audioClip: "six" };
    return { label: `${num} RUNS`, speakText: `${num} runs`, tone: "runs", audioClip: "" };
  }
  return null;
}

function classifyCommentClient(commentRaw) {
  const c = String(commentRaw || "").toLowerCase();
  if (!c) return null;
  if (/\bout\b|\bwicket\b|\bbowled\b|\bcaught\b|\blbw\b|\brun out\b|\bstumped\b/.test(c)) {
    return { label: "WICKET", speakText: "Wicket", tone: "out", audioClip: "wicket" };
  }
  if (/\bwide\b/.test(c)) return { label: "WIDE", speakText: "Wide ball", tone: "extra", audioClip: "wide" };
  if (/\bno[\s-]?ball\b/.test(c)) return { label: "NO BALL", speakText: "No ball", tone: "extra", audioClip: "no-ball" };
  if (/\bleg[\s-]?bye/.test(c)) return { label: "LEG BYE", speakText: "Leg bye", tone: "extra", audioClip: "leg-bye" };
  if (/\bbye(s)?\b/.test(c)) return { label: "BYE", speakText: "Bye", tone: "extra", audioClip: "bye" };
  if (/\bsix\b|\b6 runs\b/.test(c)) return { label: "SIX", speakText: "Six", tone: "six", audioClip: "six" };
  if (/\bfour\b|\b4 runs\b/.test(c)) return { label: "FOUR RUN", speakText: "Four runs", tone: "four", audioClip: "four-run" };
  if (/\b3 runs\b|\bthree runs\b/.test(c)) return { label: "3 RUNS", speakText: "Three runs", tone: "runs", audioClip: "three-runs" };
  if (/\b2 runs\b|\btwo runs\b|\bdouble\b/.test(c)) return { label: "DOUBLE", speakText: "Double", tone: "runs", audioClip: "double" };
  if (/\b1 run\b|\bone run\b|\bsingle\b/.test(c)) return { label: "SINGLE", speakText: "Single", tone: "runs", audioClip: "single" };
  if (/\bno run\b|\bdot ball\b|\b0 runs\b/.test(c)) return { label: "NO RUN", speakText: "No run", tone: "dot", audioClip: "no-run" };
  return null;
}

function inferToneFromLabel(label) {
  const u = String(label || "").toUpperCase();
  if (u === "WICKET" || u === "OUT" || u.includes("WICKET")) return "out";
  if (u === "SIX") return "six";
  if (u === "FOUR RUN" || u === "FOUR") return "four";
  if (u.includes("WIDE") || u.includes("NO BALL") || u.includes("BYE")) return "extra";
  if (u === "OVER") return "over";
  if (u.includes("BALL CHALOO")) return "ball_chaloo";
  if (u.includes("BREAK") || u === "STUMPS" || u === "LUNCH" || u === "TEA" || u.includes("RAIN")) return "break";
  if (u === "NO RUN") return "dot";
  if (u === "SINGLE" || u === "DOUBLE" || u.includes("RUNS")) return "runs";
  return "dot";
}

function defaultSpeakTextForLabel(label) {
  const u = String(label || "").toUpperCase();
  if (u.includes("BALL CHALOO")) return "Ball chalo";
  if (u === "NO RUN") return "No run";
  if (u === "SINGLE") return "Single";
  if (u === "DOUBLE") return "Double";
  if (u === "3 RUNS") return "Three runs";
  if (u === "FOUR RUN" || u === "FOUR") return "Four runs";
  if (u === "5 RUNS") return "Five runs";
  if (u === "SIX") return "Six";
  if (u === "WICKET" || u === "OUT") return "Wicket";
  if (u === "WIDE") return "Wide ball";
  if (u === "NO BALL") return "No ball";
  if (u === "LEG BYE") return "Leg bye";
  if (u === "BYE") return "Bye";
  if (u === "OVER") return "Over";
  if (u === "INNINGS BREAK") return "Innings break";
  return label ? label.toLowerCase() : "";
}

/**
 * Resolve exact UI label, tone, spoken commentary string, audio clip, and canonical deduplication key
 * strictly synced with the newest ball in `thisOver` & `BALL CHALOO!!` market state.
 */
export function resolveBallDisplay(actualMatch, prevSnapshot = null) {
  if (!actualMatch) {
    return { label: "INPLAY", speakText: "", audioClip: "", tone: "dot", ballKey: "", progress: [1, 0, 0, 0] };
  }

  const sc = actualMatch.score || {};
  const statusLower = String(sc.statusText || actualMatch.statusText || "").toLowerCase();
  const isCompleted =
    actualMatch.status === "completed" ||
    actualMatch.status === "resulted" ||
    Boolean(actualMatch.winner);

  const innings = Number(sc.innings) || 1;
  const overs = String(sc.overs || "0").trim();
  const totalBalls = parseOversToBalls(overs);
  const isTeamB = sc.battingTeam === "teamB" || (Number(sc.target) > 0 && !sc.battingTeam);
  const runsStr = isTeamB ? sc.teamB_runs : sc.teamA_runs;
  const currentRuns = parseInt(String(runsStr || "0").split(/[\/&]/).pop().trim(), 10) || 0;
  const currentWickets = Number(isTeamB ? (sc.teamB_wickets ?? sc.wickets ?? 0) : (sc.teamA_wickets ?? sc.wickets ?? 0)) || 0;
  const progress = [innings, totalBalls, currentRuns, currentWickets];

  if (isCompleted) {
    return { label: "RESULT", speakText: "", audioClip: "", tone: "break", ballKey: "", progress };
  }
  if (statusLower.includes("innings break")) {
    return {
      label: "INNINGS BREAK",
      speakText: "Innings break",
      audioClip: "innings-break",
      tone: "break",
      ballKey: `break:inn:${innings}`,
      progress,
    };
  }
  if (statusLower.includes("stump")) {
    return { label: "STUMPS", speakText: "Stumps", audioClip: "", tone: "break", ballKey: `break:stumps:${innings}:${totalBalls}`, progress };
  }
  if (statusLower.includes("rain")) {
    return { label: "RAIN DELAY", speakText: "Rain delay", audioClip: "", tone: "break", ballKey: `break:rain:${innings}:${totalBalls}`, progress };
  }
  if (statusLower.includes("lunch")) {
    return { label: "LUNCH", speakText: "Lunch break", audioClip: "", tone: "break", ballKey: `break:lunch:${innings}:${totalBalls}`, progress };
  }
  if (statusLower.includes("tea")) {
    return { label: "TEA", speakText: "Tea break", audioClip: "", tone: "break", ballKey: `break:tea:${innings}:${totalBalls}`, progress };
  }

  const isBallInFlight =
    actualMatch.status === "live" &&
    (actualMatch.bookmakerMarketStatus === "SUSPENDED" || actualMatch.marketStatus === "SUSPENDED");

  const thisOver = Array.isArray(sc.thisOver)
    ? sc.thisOver.map((b) => String(b ?? "").trim().replace(/^(\d+)B$/i, "$1")).filter(Boolean)
    : [];

  let resolved = null;

  // 1. Always derive from `thisOver`'s newest ball first so left `This Over` & right badge are 100% synced
  if (thisOver.length > 0) {
    const parsed = classifyBadgeTokenClient(thisOver[thisOver.length - 1]);
    if (parsed) {
      resolved = {
        ...parsed,
        ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:${parsed.label}`,
      };
    }
  }

  // 2. Backend authoritative `lastBallEvent`
  if (!resolved && sc.lastBallEvent && sc.lastBallEvent !== "RESULT") {
    const tone = inferToneFromLabel(sc.lastBallEvent);
    resolved = {
      label: sc.lastBallEvent,
      speakText: sc.lastBallSpeakText || defaultSpeakTextForLabel(sc.lastBallEvent),
      audioClip: sc.lastBallAudioClip || getAudioClipForEvent(sc.lastBallEvent),
      tone,
      ballKey: sc.lastBallKey || `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:${sc.lastBallEvent}`,
    };
  }

  // 3. `lastBall` commentary text fallback
  if (!resolved && sc.lastBall) {
    const parsed = classifyCommentClient(sc.lastBall);
    if (parsed) {
      resolved = {
        ...parsed,
        ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:${parsed.label}`,
      };
    }
  }

  // 4. Score-delta fallback against previous snapshot
  if (!resolved && prevSnapshot && prevSnapshot.overs !== undefined) {
    const wDelta = currentWickets - (Number(prevSnapshot.wickets) || 0);
    const rDelta = currentRuns - (Number(prevSnapshot.runs) || 0);
    const prevBalls = parseOversToBalls(prevSnapshot.overs);
    const sameInnings = innings === (Number(prevSnapshot.innings) || 1);
    if (sameInnings) {
      if (wDelta > 0) {
        resolved = {
          label: "WICKET",
          speakText: "Wicket",
          audioClip: "wicket",
          tone: "out",
          ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:WICKET`,
        };
      } else if (rDelta > 0 && rDelta <= 7) {
        const parsed = classifyBadgeTokenClient(String(rDelta));
        if (parsed) {
          resolved = {
            ...parsed,
            ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:${parsed.label}`,
          };
        }
      } else if (rDelta === 0 && totalBalls > prevBalls) {
        resolved = {
          label: "NO RUN",
          speakText: "No run",
          audioClip: "no-run",
          tone: "dot",
          ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:NO RUN`,
        };
      }
    }
  }

  if (isBallInFlight) {
    return {
      label: "BALL CHALOO!!",
      speakText: "Ball chalo",
      audioClip: "ball-chaloo",
      tone: "ball_chaloo",
      ballKey: `chaloo:inn:${innings}:balls:${totalBalls}`,
      progress,
      underlyingEvent: resolved?.label || "",
    };
  }

  if (resolved) return { ...resolved, progress };

  const isWholeOverCompleted = /^\d+(\.0)?$/.test(overs) && parseFloat(overs) > 0;
  if (isWholeOverCompleted) {
    return {
      label: "OVER",
      speakText: `End of over ${parseInt(overs, 10)}`,
      audioClip: "over",
      tone: "over",
      ballKey: `inn:${innings}|balls:${totalBalls}|r:${currentRuns}|w:${currentWickets}|ev:OVER`,
      progress,
    };
  }

  return {
    label: actualMatch.status === "live" ? "INPLAY" : "READY",
    speakText: "",
    audioClip: "",
    tone: "dot",
    ballKey: "",
    progress,
  };
}

/**
 * Reset commentary state for a match (e.g. when user switches matches).
 */
export function resetMatchCommentaryState(matchId) {
  const key = normMatchKey(matchId);
  if (!key) return;
  matchSpokenLedger.delete(key);
}

/**
 * Monotonic once-per-ball deduplication gate.
 * Guarantees each delivery & each `BALL CHALOO!!` cue is spoken at most ONCE across
 * Socket/REST races, OPEN/SUSPENDED flicker, and React StrictMode double effects.
 */
export function consumeBallCommentaryEvent(matchId, display, nowMs = Date.now()) {
  const mKey = normMatchKey(matchId);
  if (!mKey || !display || !display.ballKey || (!display.speakText && !display.audioClip)) return false;

  let entry = matchSpokenLedger.get(mKey);
  if (!entry) {
    entry = {
      seeded: true,
      lastProgress: display.progress || [1, 0, 0, 0],
      spokenKeys: new Set([display.ballKey]),
      lastPhrase: display.tone === "ball_chaloo" ? "" : (display.speakText || ""),
      lastSpokenAt: nowMs,
    };
    matchSpokenLedger.set(mKey, entry);
    // Initial page load seeds silently instead of speaking historical ball
    return false;
  }

  if (entry.spokenKeys.has(display.ballKey)) {
    return false;
  }

  const [inn, balls, runs, wkts] = display.progress || [1, 0, 0, 0];
  const [pInn, pBalls, pRuns, pWkts] = entry.lastProgress || [1, 0, 0, 0];
  if (inn < pInn) return false;
  if (inn === pInn && (balls < pBalls || runs < pRuns || wkts < pWkts)) {
    // Stale rollback snapshot from REST/cache — never re-announce!
    return false;
  }

  // `BALL CHALOO!!` transitions BEFORE the next ball increments runs/balls
  if (display.tone === "ball_chaloo") {
    entry.spokenKeys.add(display.ballKey);
    if (entry.spokenKeys.size > 150) {
      const first = entry.spokenKeys.values().next().value;
      entry.spokenKeys.delete(first);
    }
    return true;
  }

  // Completed ball/over outcomes require monotonic progress (unless break/over transition)
  const isBreakOrOver = display.tone === "over" || display.tone === "break";
  if (!isBreakOrOver && inn === pInn && balls <= pBalls && runs <= pRuns && wkts <= pWkts) {
    return false;
  }

  if (display.speakText && display.speakText === entry.lastPhrase && nowMs - entry.lastSpokenAt < 3500) {
    entry.spokenKeys.add(display.ballKey);
    entry.lastProgress = [inn, balls, runs, wkts];
    return false;
  }

  entry.spokenKeys.add(display.ballKey);
  if (entry.spokenKeys.size > 150) {
    const first = entry.spokenKeys.values().next().value;
    entry.spokenKeys.delete(first);
  }
  entry.lastProgress = [inn, balls, runs, wkts];
  entry.lastPhrase = display.speakText || "";
  entry.lastSpokenAt = nowMs;
  return true;
}

export function getBallEventToneClass(tone) {
  switch (tone) {
    case "out":
      return "text-red-400";
    case "six":
      return "text-amber-300";
    case "four":
      return "text-sky-300";
    case "extra":
      return "text-amber-400";
    case "ball_chaloo":
      return "text-cyan-300 animate-pulse";
    case "break":
      return "text-amber-300";
    case "over":
    case "runs":
    case "dot":
    default:
      return "text-[#00e676]";
  }
}

export function isSpeechUnlocked() {
  return speechPrimed;
}
