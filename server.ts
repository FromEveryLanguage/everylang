import 'dotenv/config'
import express from "express";
import compression from "compression";
import path from "path";
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import pLimit from 'p-limit';

import { DocumentManager } from '@y-sweet/sdk'
import { ElevenLabs, ElevenLabsClient } from '@elevenlabs/elevenlabs-js';

import { PostHog, setupExpressErrorHandler, setupExpressRequestContext } from 'posthog-node';

import { translateBlock, draftItemTranslations, runSlideTranslationAgent, buildSeedConversationPrompt, GeminiProvider, emptyUsage, mergeUsage } from './nlp.ts';
import type { TranslationTodo, TokenUsage, AgentObservability } from './nlp.ts';
import { BIBLE_TRANSLATIONS, type BibleToolCall } from './bible.ts';
import { SlideLibrary } from './slideLibrary.ts';
import { translateItem } from './src/slideItemTranslation.ts';
import {
  SlideConversationStore,
  slidesHash,
  readConversation,
  writeConversation,
  appendMessageTo,
  setStatusIn,
} from './slideConversationStore.ts';
import type { Content } from '@google/genai';
import * as Y from 'yjs';
import { buildSessionExport, renderSessionHtml, sessionExportFilename } from './sessionExport.ts';

import { AccessToken } from 'livekit-server-sdk';
import { SimulateScenarioKind } from '@livekit/rtc-node';
import TranslationSessionManager, { SPEAKS_ATTRIBUTE } from './live-audio/translation-session-manager.ts';
import { parsePauseDbfs, parseSilenceThresholdDbfs } from './live-audio/translation-bridge.ts';
import { normalizeSourceLanguage } from './src/liveAudioConfig.ts';
import { DEFAULT_SITE_LANGUAGES, parseSiteLanguages } from './src/siteLanguages.ts';
import { connectServerDoc } from './serverDoc.ts';
import { WriteAuth, auditDistinctId, formatAudit, resolveWriteAuthConfig } from './writeAuth.ts';
import {
  livekitIdentity,
  makeOrganizerGate,
  makeYsAuthHandler,
  parseLiveKitRole,
} from './writeAuthRoutes.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { makeSessionRouter } from './sessionRoutes.ts';
import { makeSlideSnapshotRouter } from './slideSnapshotRoutes.ts';
import { slideTranslationKey, type SlideTranslationEntry, type SlideTranslationLookup } from './src/slideTranslation.ts';
import { replaceDraftTranslations } from './slideSync.ts';
import { languages as FRONTEND_LANGUAGES } from './src/translationLanguages.ts';
import { limitFromEnv, makeRateLimit } from './rateLimit.ts';

// Get API keys from environment variables, crash if not set
function getEnvOrCrash(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

// Boot guard (#139). A config check that throws at the top level is meant to kill the
// process — a supervisor restarts it, the log says why. But PostHog's exception autocapture
// (below) registers its own `uncaughtException` / `unhandledRejection` listeners, and Node
// only applies its print-and-exit(1) default when there are *none*: with autocapture on, a
// missing GEMINI_API_KEY was reported and then the process sat there forever, never
// listening, looking to Docker and launchd exactly like a slow start.
//
// So until `listen` succeeds, this handler runs first (listeners fire in registration
// order) and exits. Once the server is up it is removed, and runtime exceptions go back to
// autocapture, where surviving one mid-service is the right call. Top-level `await`s reject
// rather than throw, hence both events.
const failBoot = (err: unknown) => {
  console.error('Server failed to boot:', err);
  process.exit(1);
};
process.on('uncaughtException', failBoot);
process.on('unhandledRejection', failBoot);

// Telemetry is genuinely optional: without a key the app still runs, which is what a
// contributor's first `npm run dev:server` needs. Unconfigured, the client is still
// *constructed* — with the SDK's own `disabled` switch, which short-circuits capture,
// flush and shutdown alike — rather than omitted, so neither the call sites nor
// `GeminiProvider`'s required `posthog` dependency need null handling.
//
// Exception autocapture is armed only when telemetry is real (see the boot guard above for
// what its listeners do to a boot-time throw). The key is trimmed so a whitespace-only
// value can't arm autocapture on a client the SDK has already disabled for having no key.
const posthogKey = process.env.VITE_PUBLIC_POSTHOG_KEY?.trim();
const telemetryEnabled = Boolean(posthogKey);
if (!telemetryEnabled) {
  console.log('[telemetry] VITE_PUBLIC_POSTHOG_KEY unset — PostHog disabled, events dropped');
}
const phClient = new PostHog(posthogKey ?? '', {
  host: process.env.VITE_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com',
  enableExceptionAutocapture: telemetryEnabled,
  disabled: !telemetryEnabled,
});

// The hot incremental notes path. Overridable because Google retires and gates models
// faster than this code changes: since Sept 2026 the 2.5 models answer 404 to any key
// without prior 2.5 usage, which silently broke notes translation on fresh keys.
const geminiProvider = new GeminiProvider({
  apiKey: getEnvOrCrash('GEMINI_API_KEY'),
  defaultModel: process.env.GEMINI_NOTES_MODEL || "gemini-3.5-flash-lite",
  maxTokens: 8192,
  posthog: phClient
});

// Stronger model for whole-item slide drafting (pre-translation/review): one call
// translates all slides into all languages and sorts a multilingual reference dump into
// the right languages, so capability matters more than the latency/cost of the hot
// incremental notes path (which stays on defaultModel). Override via GEMINI_STRONG_MODEL.
const STRONG_MODEL = process.env.GEMINI_STRONG_MODEL || 'gemini-3.7-flash';

// General context injected into every slide-translation prompt: the setting and the intent
// of the translations. Steers register and reminds the model these are for understanding,
// not singing or literal liturgical reading. Override with SLIDE_TRANSLATION_CONTEXT.
const SLIDE_TRANSLATION_CONTEXT = process.env.SLIDE_TRANSLATION_CONTEXT ||
  'These slides are shown at a Presbyterian Church in America (PCA) worship service. The ' +
  'translations are provided alongside the service so non-English speakers can follow along — ' +
  'they are for understanding and reference, not for congregational singing or as an official ' +
  'literal/liturgical rendering. When writing new translations, aim for clear and natural wording. ' +
  'However, that does NOT apply to Scripture texts; they should be looked up using the tool and ' +
  'the wording used without revision, even if it seems dated or awkward.';

const ySweetConnectionString = getEnvOrCrash("YSWEET_CONNECTION_STRING");
// The userinfo part of a ys:// string is Y-Sweet's server token, a full-access credential.
console.log('Y-Sweet Connection String:', ySweetConnectionString.replace(/\/\/[^@/]*@/, '//***@'));
const documentManager = new DocumentManager(ySweetConnectionString);

const elevenLabsClient = new ElevenLabsClient({
  apiKey: getEnvOrCrash('ELEVENLABS_API_KEY'),
});

// TTS Configuration: Limit concurrent requests to prevent API spam
const TTS_MAX_CONCURRENT = parseInt(process.env.TTS_MAX_CONCURRENT || '2', 10);
const ttsLimiter = pLimit(TTS_MAX_CONCURRENT);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUDIO_CACHE_DIR = 'audio-cache';

// Ensure audio cache directory exists
await fs.mkdir(AUDIO_CACHE_DIR, { recursive: true });

// Persistent slide-translation library. Defaults into the audio-cache dir so it
// rides along with the existing Docker volume; override with SLIDE_LIBRARY_PATH.
const SLIDE_LIBRARY_PATH =
  process.env.SLIDE_LIBRARY_PATH || path.join(AUDIO_CACHE_DIR, 'slide-library.json');
const slideLibrary = new SlideLibrary(SLIDE_LIBRARY_PATH);
await slideLibrary.load();
console.log(`Slide translation library: ${SLIDE_LIBRARY_PATH} (${slideLibrary.list().length} entries)`);

// The server-owned "current session" (#111): the pin an operator sets from /status, the
// Proclaim service's proposal, and the recent-writer sightings that make a disagreement
// visible. Rides the same Docker volume as the slide library so a pin survives a restart.
const SESSION_REGISTRY_PATH =
  process.env.SESSION_REGISTRY_PATH || path.join(AUDIO_CACHE_DIR, 'current-session.json');
// The congregation's zone, not the container's. Moving the date formula off the browser
// moved it onto a clock that is UTC by default, which would file a Sunday-evening service
// under Monday. Worth logging: a wrong zone here is a wrong doc for everyone.
const sessionRegistry = new SessionRegistry(SESSION_REGISTRY_PATH, process.env.SESSION_TIMEZONE);
await sessionRegistry.load();
const bootSession = sessionRegistry.current();
console.log(
  `Current session: ${bootSession.docId} (${bootSession.source}), ` +
  `timezone ${sessionRegistry.zone}, state in ${SESSION_REGISTRY_PATH}`,
);

// Per-item agent conversations. The agent runs here, but the conversation is stored in the
// per-day Y-Sweet doc (so it survives restarts and streams live to the review screen); this
// store manages the server's write connection to that doc.
const slideConversations = new SlideConversationStore(documentManager);

/** Stable conversation key: the Proclaim itemId when present, else a content hash. */
function conversationKey(itemId: string | undefined, slides: string[]): string {
  return itemId && itemId.trim() ? itemId.trim() : `hash:${slidesHash(slides)}`;
}

/**
 * PostHog LLM-observability tags for a slide-translation conversation. The conversation id
 * is the trace id, so every generation (initial draft + follow-ups) groups into one trace;
 * the day's docId is the distinct id, so a day's review work groups under one "user".
 */
function slideObservability(
  conversationId: string,
  docId: string,
  extra?: Record<string, unknown>,
): AgentObservability {
  return {
    distinctId: docId,
    traceId: conversationId,
    properties: { conversationId, docId, ...extra },
  };
}

/**
 * Report a Bible lookup to PostHog, keyed to the same conversation as the LLM trace so it
 * lines up with the agent's generations (`$ai_trace_id`) instead of the old hardcoded
 * 'slide-review' distinct id that lumped every lookup together.
 */
function recordBibleLookup(call: BibleToolCall, conversationId: string, docId: string): void {
  phClient.capture({
    distinctId: docId,
    event: 'bible_lookup',
    properties: {
      $ai_trace_id: conversationId,
      conversationId,
      reference: call.reference,
      ok: call.ok,
      foundLanguages: call.foundLanguages,
      missingLanguages: call.missingLanguages,
    },
  });
}


// ---------------------------------------------------------------------------
// Write authorization (shared keys, not user logins — see writeAuth.ts).
//
// Reading is open to anyone: viewers get read-only Y-Sweet tokens, TTS and listener
// LiveKit tokens with no key at all. What a key protects is the ability to *write* —
// full doc tokens, the broadcaster's microphone, and the endpoints that spend money on
// models and TTS.
//
// Defaults to `observe`: every privileged request is checked and recorded, and then
// allowed regardless. That makes it safe to ship keys to the clients first and read
// the logs for a week before flipping WRITE_AUTH_MODE=enforce.
// ---------------------------------------------------------------------------
const writeAuthConfig = resolveWriteAuthConfig(process.env);
for (const notice of writeAuthConfig.notices) console.log(notice);

// The (route, key) pairs already logged as ok. A key that works keeps working, so after
// its first success the line says nothing new — and the Proclaim heartbeat alone was
// ~6,600 of them a month, burying the refusals this log exists to show.
const writeAuthOkLogged = new Set<string>();

const writeAuth = new WriteAuth(writeAuthConfig, (audit) => {
  // Log every refusal (and each key's first success per route), and mirror every
  // outcome to PostHog so the observe week can be read as a chart ("is the Proclaim
  // service presenting a key yet?") rather than by grepping.
  const line = formatAudit(audit);
  if (audit.status === 'ok') {
    const seen = `${audit.route} ${audit.label}`;
    if (!writeAuthOkLogged.has(seen)) {
      writeAuthOkLogged.add(seen);
      console.log(`${line} (first ok for this key here; later ones not logged)`);
    }
  } else console.warn(line);
  phClient.capture({
    distinctId: auditDistinctId(audit),
    event: 'write_auth_check',
    properties: {
      route: audit.route,
      status: audit.status,
      keyLabel: audit.label,
      mode: audit.mode,
      refused: audit.refused,
      // Attribution for the misses. Without these, every unauthorized request in the
      // observe window collapses into one anonymous total, which cannot answer the only
      // question that window exists to ask: *which* device still needs a key.
      ip: audit.client.ip,
      userAgent: audit.client.userAgent,
      keyFingerprint: audit.client.keyFingerprint,
    },
  });
});

/**
 * Gate a route that is *always* privileged. Routes where only some requests are
 * privileged (asking for an editor token, or for the broadcaster's microphone) call
 * `writeAuth.check`/`gate` inline instead, so an ordinary viewer request stays open.
 */
function requireWriteKey(route: string): express.RequestHandler {
  return (req, res, next) => {
    if (writeAuth.gate(req, res, route)) next();
  };
}

// ---------------------------------------------------------------------------
// Rate limits for the two endpoints a write key can't protect (see rateLimit.ts).
//
// Listeners call these legitimately and often, so they can't require a key — which makes
// them the whole of the unmetered spend once enforcement closes everything else. The
// defaults sit far above a real service (a listener pings /translate every 10s; auto-speak
// fetches one line at a time) because a congregation shares one public address and the
// thing being stopped is a script in a loop, not a busy Sunday. Set either to 0 to disable.
// ---------------------------------------------------------------------------
const TTS_RATE_LIMIT_PER_MIN = limitFromEnv(process.env.TTS_RATE_LIMIT_PER_MIN, 600);
const TRANSLATE_RATE_LIMIT_PER_MIN = limitFromEnv(
  process.env.TRANSLATE_RATE_LIMIT_PER_MIN,
  1200,
);

function makeCostLimiter(route: string, limit: number): express.RequestHandler {
  console.log(
    `[rate-limit] ${route}: ${limit > 0 ? `${limit}/min per caller` : 'disabled'}`,
  );
  return makeRateLimit({
    route,
    limit,
    onLimited: ({ caller, count }) => {
      console.warn(`[rate-limit] ${route} capped ${caller} at ${count} requests in a minute`);
      phClient.capture({
        distinctId: caller,
        event: 'rate_limited',
        properties: { route, count, limit },
      });
    },
  });
}

const ttsRateLimit = makeCostLimiter('/api/tts', TTS_RATE_LIMIT_PER_MIN);
const translateRateLimit = makeCostLimiter(
  '/api/livekit/translate',
  TRANSLATE_RATE_LIMIT_PER_MIN,
);

const app = express();
// Compress before anything is served: nothing in front of us does it (Fly's proxy passes
// bodies through), and `express.static` never compresses on its own — so this has to stay
// *above* the static middleware to have any effect on the bundle, which is the whole point.
// The eager JS chunk is ~680 KB on the wire uncompressed and ~210 KB gzipped.
// `compression` negotiates br > gzip > deflate from Accept-Encoding, and skips types that
// are already compressed, so the cached mp3s under /audio-cache pass through untouched.
app.use(compression());
// Vite content-hashes everything under /assets, so a URL there *is* its content: cache it
// for a year and never revalidate. The unhashed entry points (index.html, sw.js) are what
// name the current hashes, so they must always be revalidated — an ETag 304 when nothing
// changed — or a deploy stays invisible until the browser feels like refetching them.
// Old bundles never need invalidating: a new index.html simply stops asking for them.
// The year is granted per file, only to names carrying Vite's `-[hash]` suffix: anything
// else that ends up under /assets (a stray file in public/assets/, a renamed output) would
// otherwise be pinned in every browser until it happened to change name.
const VITE_HASHED_NAME = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+(?:\.map)?$/;
app.use('/assets', express.static('dist/assets', {
  setHeaders: (res, filePath) => {
    if (VITE_HASHED_NAME.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));
app.use(express.static("dist", {
  setHeaders: (res, filePath) => {
    if (/(?:^|\/)(?:index\.html|sw\.js)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
// A Proclaim snapshot is the whole service order, every slide of every item plus each item's
// own translation screen, and the default 100kb is within reach of a long service. Registered
// first so this route's body is parsed with the larger limit (the general parser then skips it).
app.use('/api/proclaim', express.json({ limit: '5mb' }));
app.use(express.json());
app.use('/audio-cache', express.static(AUDIO_CACHE_DIR));

// PostHog's express integration comes in two halves with opposite ordering rules, and both
// matter here. This one is the *first* middleware on purpose: it opens an AsyncLocalStorage
// context per request, so every `phClient.captureException(...)` fired deeper in a handler
// picks up the method, path, IP and tracing headers without us threading `req` around. The
// error handler is the other half and is registered last — see the note above `app.listen`.
setupExpressRequestContext(phClient, app);


// Public config: PostHog for services that report to the same project (the Proclaim
// install script reads only these two), and the landing page's per-deployment settings
// (issue #133). SITE_LANGUAGES is validated here at boot, so a typo'd code stops the
// server rather than quietly disappearing from the page.
const SITE_NAME = process.env.SITE_NAME?.trim() ?? '';
const SITE_LANGUAGES = parseSiteLanguages(process.env.SITE_LANGUAGES, DEFAULT_SITE_LANGUAGES);
app.get('/api/config', (_req, res) => {
  res.json({
    posthogKey: process.env.VITE_PUBLIC_POSTHOG_KEY ?? '',
    posthogHost: process.env.VITE_PUBLIC_POSTHOG_HOST ?? '',
    siteName: SITE_NAME,
    siteLanguages: SITE_LANGUAGES,
    sourceLanguage: DEFAULT_SOURCE_LANGUAGE_ENV,
  });
});

// Y-Sweet token issuance. The decision lives in writeAuthRoutes.ts so it can be tested
// without standing up Y-Sweet, LiveKit and PostHog.
app.post(
  '/api/ys-auth',
  makeYsAuthHandler({
    writeAuth,
    // The SDK takes `docId?`, and treats a falsy one as "make me a new doc" — so an
    // absent id has always meant the same thing here whether it arrived as null or not.
    issueToken: (docId, authorization) =>
      documentManager.getOrCreateDocAndToken(docId ?? undefined, { authorization }),
    log: (message) => console.log(message),
    // Every writable token is a sighting: this is the log line that told the truth in
    // #111 while the service's own logs did not, now recorded where /status can show it.
    onGrantFull: (docId, label) => {
      if (docId) sessionRegistry.noteWriter(label ?? 'unlabeled-writer', docId);
    },
  }),
);

// The current session: read by every client, set by an operator, proposed by the
// Proclaim service. See sessionRegistry.ts for why this is a server-owned fact.
app.use(
  '/api/session',
  makeSessionRouter({
    registry: sessionRegistry,
    requireWriteKey,
    log: (message) => console.log(message),
  }),
);

// The Proclaim feed (ADR-001): the service posts what Proclaim shows; publishing it into the
// session doc and translating ahead happen here, against a synced doc, in one process.
// Languages to translate slides into ahead of time. Defaults to the frontend's picker, which
// is what viewers can choose and therefore what is worth paying for.
const SLIDE_TRANSLATION_LANGUAGES = (process.env.SLIDE_TRANSLATION_LANGUAGES ?? FRONTEND_LANGUAGES.join(','))
  .split(',')
  .map((language) => language.trim())
  .filter(Boolean);
console.log(`[slides] translating ahead into: ${SLIDE_TRANSLATION_LANGUAGES.join(', ') || '(none)'}`);
app.use(
  '/api/proclaim',
  makeSlideSnapshotRouter({
    registry: sessionRegistry,
    writeAuth,
    getDoc: (docId) => slideConversations.getDoc(docId),
    languages: SLIDE_TRANSLATION_LANGUAGES,
    library: slideLibrary,
    translate: async ({ slides, itemTitle, itemId, docId, docLookup }) => {
      try {
        const { translations } = await draftItem({
          slides,
          // Library first (a reviewer's save wins), then what the doc already has (#186).
          lookup: (language, text) => slideLibrary.lookup(language, text) ?? docLookup(language, text),
          languages: SLIDE_TRANSLATION_LANGUAGES,
          docId,
          itemTitle: itemTitle && itemTitle !== 'Unknown' ? itemTitle : undefined,
          itemId,
          source: 'translateAhead',
        });
        console.log(`[slides] translated ahead: ${itemId} (${itemTitle}) into ${docId}`);
        return translations;
      } catch (err) {
        console.warn(`[slides] translate-ahead failed for ${itemId} (${itemTitle}):`, err);
        if (err instanceof Error) phClient.captureException(err);
        return null;
      }
    },
    log: (message) => console.log(message),
    onError: (err) => {
      console.warn('[slides] translate-ahead error:', err);
      if (err instanceof Error) phClient.captureException(err);
    },
  }),
);


// ---------------------------------------------------------------------------
// Live speech-to-speech translation (Gemini Live + LiveKit)
//
// Self-contained, opt-in feature. If the LIVEKIT_* env vars are unset these
// routes return 503 and the rest of the app is unaffected. The LiveKit room
// name is the Y-Sweet doc id, so audio rooms line up 1:1 with outline sessions.
// The speaker (editor) always joins as ORGANIZER_IDENTITY; per-language
// translator bots subscribe to that identity.
// ---------------------------------------------------------------------------
const ORGANIZER_IDENTITY = 'organizer-host';

function getLiveKitConfig(): { url: string; apiKey: string; apiSecret: string } | null {
  const url = process.env.LIVEKIT_URL;
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  if (!url || !apiKey || !apiSecret) return null;
  return { url, apiKey, apiSecret };
}

// The cost path's only knob: the dBFS level below which the organizer's mic counts as
// silence, at which point a bridge suspends its Gemini socket. Unset (the default)
// means bridges never suspend. The goaway/reconnect buffering is independent of this
// and always on, as is the default translator — silence gating no longer decides
// which bridges exist, only what an existing one does while nobody is speaking.
const SILENCE_THRESHOLD_DBFS = parseSilenceThresholdDbfs(process.env.LIVE_AUDIO_SILENCE_THRESHOLD_DBFS);

// The level a gap between words falls below, which session swaps wait for. Depends on
// the sound board; the default and how it was measured are at PAUSE_DBFS.
const PAUSE_BAR_DBFS = parsePauseDbfs(process.env.LIVE_AUDIO_PAUSE_DBFS);

// What a session is assumed to be spoken in when its broadcaster doesn't declare a
// language — an older client, or the unattended macOS audio feeder, which publishes as
// organizer with no UI to ask. Browsers say so per session (see src/liveAudioConfig.ts);
// this is the deployment-wide fallback, and `en` keeps every existing install as it was.
const DEFAULT_SOURCE_LANGUAGE_ENV = normalizeSourceLanguage(process.env.LIVE_AUDIO_SOURCE_LANGUAGE);

// Give the translation manager what it needs to persist transcripts into Yjs and
// reap idle translator bots. No-op for transcript/reaper if LiveKit is unconfigured.
{
  const lk = getLiveKitConfig();
  if (lk) {
    TranslationSessionManager.getInstance().init({
      docFactory: (docId) => connectServerDoc(docId, documentManager),
      livekit: lk,
      telemetry: phClient,
      silenceThresholdDbfs: SILENCE_THRESHOLD_DBFS,
      pauseDbfs: PAUSE_BAR_DBFS,
      defaultSourceLanguage: DEFAULT_SOURCE_LANGUAGE_ENV,
    });
    console.log(`[server] Live-audio default spoken language: ${DEFAULT_SOURCE_LANGUAGE_ENV}`);
    console.log(
      `[server] Live-audio silence gating (cost path): ${
        Number.isFinite(SILENCE_THRESHOLD_DBFS) ? `${SILENCE_THRESHOLD_DBFS} dBFS` : 'disabled'
      }; pause bar ${PAUSE_BAR_DBFS} dBFS`
    );
  }
}

// Issue a LiveKit access token. role 'organizer' => can publish (the speaker);
// 'attendee' (the default) => subscribe-only listener. Any other role is refused rather
// than coerced. The participant identity is derived from the role here, never taken from
// the request — see livekitIdentity in writeAuthRoutes.ts for why that matters.
app.post('/api/livekit/token', makeOrganizerGate(writeAuth), async (req, res) => {
  try {
    const lk = getLiveKitConfig();
    if (!lk) return res.status(503).json({ error: 'LiveKit not configured' });

    const room = req.body?.room as string | undefined;
    // The language this listener wants translated (BCP-47). Carried as a participant
    // attribute so the translation supervisor can read demand straight from room
    // presence — no refcount, no beacon. Optional: attribute-less listeners still get
    // the default bridge, and their /translate request stamps their language.
    const listenLanguage = req.body?.listenLanguage as string | undefined;
    // The language the broadcaster is speaking (BCP-47), from the broadcast pane. Rides
    // into the room as the `speaks` attribute so the translation supervisor reads it
    // from the same presence snapshot it reads everything else from.
    const speakLanguage = req.body?.speakLanguage as string | undefined;
    if (!room) {
      return res.status(400).json({ error: 'Missing room' });
    }
    const role = parseLiveKitRole(req.body?.role);
    if (!role) {
      return res.status(400).json({ error: 'Unknown role' });
    }

    // Organizer requests were already gated by makeOrganizerGate above; anything that
    // reaches here either presented a valid key or didn't ask for the microphone.
    const isOrganizer = role === 'organizer';

    // Derived from the role, never read from the body — a client-chosen identity is a
    // claim on someone else's seat in the room. See livekitIdentity in writeAuthRoutes.ts.
    // Clients may still send `identity`; it is ignored, so old ones keep working.
    const identity = livekitIdentity(role, ORGANIZER_IDENTITY);

    const at = new AccessToken(lk.apiKey, lk.apiSecret, {
      identity,
      name: identity,
      ttl: '4h',
      attributes: isOrganizer
        ? {
            role: 'organizer',
            ...(speakLanguage ? { [SPEAKS_ATTRIBUTE]: speakLanguage } : {}),
          }
        : listenLanguage
          ? { listen: listenLanguage }
          : undefined,
    });
    at.addGrant({
      roomJoin: true,
      room,
      canPublish: isOrganizer,
      canSubscribe: true,
      canPublishData: isOrganizer,
    });
    const token = await at.toJwt();

    // Tell the supervisor now rather than waiting for the broadcaster to appear in a
    // presence snapshot: a listener's /translate can land first, and a bridge started
    // before the language is known would file the transcript under the wrong one.
    if (isOrganizer) {
      TranslationSessionManager.getInstance().setSourceLanguage(room, speakLanguage);
      // The room name *is* the doc id — the third party in #111 that computed the current
      // session for itself. A broadcaster publishing into a room that isn't the current
      // session is the same silent mismatch as the Proclaim service writing to last
      // week's doc, so it is recorded the same way and shows up on the same screen.
      sessionRegistry.noteWriter('broadcaster', room);
    }

    // A token request means room presence is about to change — poke the translation
    // supervisor so it reconciles this room within seconds instead of on its next
    // tick. Delayed a beat so the requester has actually joined by the time the
    // supervisor looks. Latency-only: the interval loop converges regardless.
    setTimeout(() => TranslationSessionManager.getInstance().poke(room), 2_000).unref?.();

    return res.json({ token, serverUrl: lk.url });
  } catch (error) {
    phClient.captureException(error);
    console.error('LiveKit token error:', error);
    return res.status(500).json({ error: 'Failed to issue LiveKit token' });
  }
});

// Request (or reuse) a translator bot for a language in a room. The bot spins
// up a Gemini Live session and publishes translated audio as `translator-<code>`.
app.post('/api/livekit/translate', translateRateLimit, async (req, res) => {
  try {
    if (!getLiveKitConfig()) return res.status(503).json({ error: 'LiveKit not configured' });

    const sessionId = req.body?.sessionId as string | undefined;
    const targetLanguage = req.body?.targetLanguage as string | undefined; // BCP-47 code, e.g. "fr"
    if (!sessionId || !targetLanguage) {
      return res.status(400).json({ error: 'Missing sessionId or targetLanguage' });
    }

    const manager = TranslationSessionManager.getInstance();
    const bridge = await manager.getOrCreate(sessionId, targetLanguage, ORGANIZER_IDENTITY);
    return res.json({
      translatorIdentity: bridge.identity,
      status: bridge.status,
      targetLanguage: bridge.targetLanguage,
    });
  } catch (error) {
    phClient.captureException(error);
    console.error('LiveKit translate error:', error);
    return res.status(500).json({ error: 'Failed to start translation: ' + (error as Error).message });
  }
});

// List active translator bots + listener counts for a room (drives the speaker dashboard).
app.get('/api/livekit/translate/status', (req, res) => {
  try {
    if (!getLiveKitConfig()) return res.status(503).json({ error: 'LiveKit not configured' });
    const sessionId = req.query?.sessionId as string | undefined;
    if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });
    const manager = TranslationSessionManager.getInstance();
    return res.json({ translations: manager.getActiveTranslations(sessionId) });
  } catch (error) {
    phClient.captureException(error);
    console.error('LiveKit status error:', error);
    return res.status(500).json({ error: 'Failed to get translation status' });
  }
});


// Force a LiveKit reconnection scenario on a session's translator bridges.
//
// A full reconnect is what silently deafened both bridges on 2026-07-12, and it cannot be
// waited for — it's the SDK's escalation when a resume fails, driven by server-side events
// rather than by elapsed time. Without this route, verifying that the bridge survives one
// means running a whole service and hoping. With it, the check takes seconds:
//
//   curl -X POST localhost:8000/api/livekit/translate/simulate \
//     -H 'content-type: application/json' -H "x-write-key: $WRITE_KEY" \
//     -d '{"sessionId":"doc-2026-07-13","scenario":"fullReconnect"}'
//
// `"scenario":"geminiGoAway"` (optional `"timeLeftS"`) instead fakes Gemini's ~9-minute
// session warning, to watch a swap land on a pause and the old session drain.
//
// …then confirm translation audio keeps flowing and `organizer_audio_reconciled` fires with
// trigger "reconnected". See docs/live-audio-journal.md.
//
// Chaos endpoint: refuses to run in production, since it deliberately breaks a live room.
// Also behind a write key (`requireWriteKey`), so it follows WRITE_AUTH_MODE: in `observe`
// mode a missing key is logged, not refused.
const SIMULATE_SCENARIOS: Record<string, SimulateScenarioKind> = {
  fullReconnect: SimulateScenarioKind.SIMULATE_FULL_RECONNECT,
  signalReconnect: SimulateScenarioKind.SIMULATE_SIGNAL_RECONNECT,
  nodeFailure: SimulateScenarioKind.SIMULATE_NODE_FAILURE,
  migration: SimulateScenarioKind.SIMULATE_MIGRATION,
  serverLeave: SimulateScenarioKind.SIMULATE_SERVER_LEAVE,
};

app.post('/api/livekit/translate/simulate', requireWriteKey('/api/livekit/translate/simulate'), async (req, res) => {
  try {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_CHAOS_ENDPOINT !== '1') {
      return res.status(403).json({ error: 'Chaos endpoint disabled in production' });
    }
    if (!getLiveKitConfig()) return res.status(503).json({ error: 'LiveKit not configured' });

    const sessionId = req.body?.sessionId as string | undefined;
    const scenario = (req.body?.scenario as string | undefined) ?? 'fullReconnect';
    if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });

    const manager = TranslationSessionManager.getInstance();

    // Not a LiveKit scenario: a synthetic Gemini goAway, so the session-swap path can
    // be exercised on demand instead of nine minutes into a session. Optional
    // `timeLeftS` (default 50, what Gemini actually sends) sets the deadline.
    if (scenario === 'geminiGoAway') {
      const timeLeftS = Number(req.body?.timeLeftS ?? 50);
      const languages = manager.simulateGoAway(sessionId, timeLeftS * 1000);
      if (languages.length === 0) {
        return res.status(404).json({ error: `No active translator bridges for ${sessionId}` });
      }
      console.warn(`[chaos] Simulated Gemini goAway (${timeLeftS}s) on ${sessionId} for: ${languages.join(', ')}`);
      return res.json({ success: true, scenario, languages });
    }

    const kind = SIMULATE_SCENARIOS[scenario];
    if (kind === undefined) {
      return res.status(400).json({
        error: `Unknown scenario '${scenario}'`,
        available: [...Object.keys(SIMULATE_SCENARIOS), 'geminiGoAway'],
      });
    }

    const languages = await manager.simulateScenario(sessionId, kind);
    if (languages.length === 0) {
      return res.status(404).json({ error: `No active translator bridges for ${sessionId}` });
    }
    console.warn(`[chaos] Simulated ${scenario} on ${sessionId} for: ${languages.join(', ')}`);
    return res.json({ success: true, scenario, languages });
  } catch (error) {
    phClient.captureException(error);
    console.error('LiveKit simulate error:', error);
    return res.status(500).json({ error: 'Failed to simulate scenario' });
  }
});


app.post('/api/requestTranslatedBlocks', requireWriteKey('/api/requestTranslatedBlocks'), async (req, res) => {
  console.log('Request translated blocks:', req.body);
  const translationTodos = (req.body?.translationTodos as [TranslationTodo]) ?? [];
  const language = req.body?.language;

  const promises = translationTodos.map(async (todo) => {
    return await translateBlock(geminiProvider, todo, language);
  });

  let results;
  try {
    results = await Promise.all(promises);
  } catch (error) {
    // Left to Express, an upstream Gemini error's own `status` becomes this route's status:
    // a retired or gated model surfaced as a bare 404 that looked like a missing route.
    // Name it as the upstream failure it is, with Gemini's message for the client to show.
    console.error('Notes translation failed:', error);
    return res.status(502).json({
      ok: false,
      error: `Gemini (${geminiProvider.defaultModel}): ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return res.json({
    ok: true,
    results
  });
});

// --- Slide translation library (what reviewers saved; persists across services) ---

// List all saved entries.
app.get('/api/slideLibrary', (_req, res) => {
  return res.json({ ok: true, entries: slideLibrary.list() });
});

// Batch lookup of saved entries for one language. Body: { language, texts: string[] }.
// Returns entries[] aligned with texts (null where there is no saved entry).
app.post('/api/slideLibrary/lookup', (req, res) => {
  const language = req.body?.language as string | undefined;
  const texts = (req.body?.texts as string[]) ?? [];
  if (!language) {
    return res.status(400).json({ ok: false, error: 'Missing language' });
  }
  const entries = texts.map((text) => slideLibrary.lookup(language, text) ?? null);
  return res.json({ ok: true, entries });
});

// Upsert a saved translation. Body: { language, sourceText, text, provenance? }.
// Writes to the persistent library on disk, so unlike the lookups above it needs a key.
app.post('/api/slideLibrary', requireWriteKey('/api/slideLibrary'), async (req, res) => {
  const { language, sourceText, text, provenance } = req.body ?? {};
  if (!language || typeof sourceText !== 'string' || typeof text !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing language, sourceText, or text' });
  }
  const record = await slideLibrary.upsert({ language, sourceText, text, provenance });
  return res.json({ ok: true, record });
});

/**
 * Translate a whole service item, reusing saved library entries and filling the rest with
 * one strong-model call for all languages at once, and record the agent conversation in the
 * session doc for the review screen. Shared by `/api/translateItem` (the review screen's
 * "draft") and the server's own translate-ahead worker for the Proclaim feed.
 *
 * `reference` is a free-text dump (possibly multilingual, arbitrarily segmented) the model
 * uses where it covers a target language. `itemTitle` (e.g. "Psalm 23") is a lookup cue the slide text lacks. `itemId` keys the
 * conversation so the review screen can find it; ad-hoc pastes fall back to a content hash.
 */
async function draftItem({
  slides,
  languages: requestedLanguages,
  docId,
  reference,
  itemTitle,
  itemId,
  source,
  lookup = slideLibrary.toLookup(),
}: {
  slides: string[];
  languages: string[];
  /**
   * Which slides count as already translated (the model gets only the rest). The library by
   * default: the review screen's Re-translate is an explicit request for fresh drafts.
   */
  lookup?: SlideTranslationLookup;
  docId: string;
  reference?: string;
  itemTitle?: string;
  itemId?: string;
  source: string;
}) {
  // Stable conversation id up front so it can tag the LLM trace (and any bible_lookup events)
  // as the agent runs — this is what makes a conversation's generations group in PostHog.
  const conversationId = conversationKey(itemId, slides);
  const observability = slideObservability(conversationId, docId, {
    itemTitle: itemTitle || undefined,
    source,
  });
  // The raw agent history, captured so we can persist it for review + follow-ups.
  let conversationMessages: Content[] = [];
  // Token usage across the draft's model calls (surfaced so cache hits/cost are visible).
  let usage: TokenUsage = emptyUsage();
  const translations = await translateItem({
    slides,
    languages: requestedLanguages,
    lookup,
    translate: ({ slides: sourceSlides, targets }) =>
      draftItemTranslations(geminiProvider, {
        sourceSlides,
        targets,
        referenceText: reference || undefined,
        generalContext: SLIDE_TRANSLATION_CONTEXT,
        itemTitle: itemTitle || undefined,
        model: STRONG_MODEL,
        observability,
        onToolCall: (call) => recordBibleLookup(call, conversationId, docId),
        onConversation: (messages) => {
          conversationMessages = messages;
        },
        onUsage: (runUsage) => {
          usage = mergeUsage(usage, runUsage);
        },
      }),
  });

  // Persist the conversation so the review screen can show the agent's reasoning/tool calls
  // and post follow-ups. When no model call was needed (every slide already in the library),
  // seed a context-only conversation — slides + current translations + general context — so a
  // later follow-up resumes with real context instead of replying blind, without spending a
  // model call now.
  const seededMessages: Content[] = conversationMessages.length > 0
    ? conversationMessages
    : [{
        role: 'user',
        parts: [{
          text: buildSeedConversationPrompt({
            slides,
            translations,
            generalContext: SLIDE_TRANSLATION_CONTEXT,
          }),
        }],
      }];
  const conversationsMap = await slideConversations.getConversationsMap(docId);
  writeConversation(conversationsMap, {
    itemId: conversationId,
    itemTitle: itemTitle || '',
    slides,
    slidesHash: slidesHash(slides),
    languages: requestedLanguages,
    messages: seededMessages,
    status: 'idle',
    usage,
  });

  return { translations, conversationId };
}

// The review screen's "draft" for one item. Body: { slides, languages, docId, reference?,
// itemTitle?, itemId? } — see draftItem.
app.post('/api/translateItem', requireWriteKey('/api/translateItem'), async (req, res) => {
  const slides = (req.body?.slides as string[]) ?? [];
  const requestedLanguages = (req.body?.languages as string[]) ?? [];
  // The per-day doc the conversation belongs to (where the browser reads it live).
  const docId = (req.body?.docId as string | undefined)?.trim();
  if (!Array.isArray(slides) || requestedLanguages.length === 0) {
    return res.status(400).json({ ok: false, error: 'Missing slides or languages' });
  }
  if (!docId) return res.status(400).json({ ok: false, error: 'Missing docId' });

  const result = await draftItem({
    slides,
    languages: requestedLanguages,
    docId,
    reference: (req.body?.reference as string | undefined)?.trim(),
    itemTitle: (req.body?.itemTitle as string | undefined)?.trim(),
    itemId: (req.body?.itemId as string | undefined)?.trim(),
    source: 'translateItem',
  });
  // The review screen reads drafts from the doc, like every viewer, so they go there directly.
  replaceDraftTranslations(await slideConversations.getDoc(docId), slides, result.translations);
  return res.json({ ok: true, ...result });
});

// The review screen reads the conversation live from the `slideConversations` Y.Map in its
// own doc, so there's no GET endpoint — the writes below stream straight to watchers.

// Send a follow-up message to an item's agent and resume the loop. The model may answer in
// text and/or revise translations via set_translations; revised entries are written into the
// slideTranslations Y.Map (and returned, so the browser can drop its unsaved edits to those
// slides). Conversation progress (status, agent reasoning, tool calls) streams live via the
// slideConversations Y.Map.
app.post('/api/slideConversation/message', requireWriteKey('/api/slideConversation/message'), async (req, res) => {
  const itemId = (req.body?.itemId as string | undefined)?.trim();
  const text = (req.body?.text as string | undefined)?.trim();
  const docId = (req.body?.docId as string | undefined)?.trim();
  // The reviewer's current per-language drafts, index-aligned with the conversation's slides.
  // The browser holds the live state (drafts may have been hand-edited since the draft run),
  // so it sends it along; the agent needs it to make targeted `revise_translation` edits.
  const currentTranslations = (req.body?.currentTranslations as
    | Record<string, (string | null)[]>
    | undefined) ?? undefined;
  if (!itemId || !text) {
    return res.status(400).json({ ok: false, error: 'Missing itemId or text' });
  }
  if (!docId) return res.status(400).json({ ok: false, error: 'Missing docId' });

  const conversationsMap = await slideConversations.getConversationsMap(docId);
  const stored = readConversation(conversationsMap, itemId);
  if (!stored) return res.status(404).json({ ok: false, error: 'No conversation' });

  // Work on a copy; the agent appends to `messages` in place, and Yjs values must not be
  // mutated outside a set(). We re-snapshot the whole conversation as it progresses.
  const conversation = structuredClone(stored);
  conversation.messages.push({ role: 'user', parts: [{ text }] });
  conversation.status = 'running';
  writeConversation(conversationsMap, conversation);

  const bibleLanguages = conversation.languages.filter((language) => BIBLE_TRANSLATIONS[language]);
  // Same trace id as the initial draft so this follow-up's generations group with it.
  const observability = slideObservability(itemId, docId, { source: 'followUp' });
  try {
    const result = await runSlideTranslationAgent(geminiProvider, {
      sourceSlides: conversation.slides,
      messages: conversation.messages, // mutated in place
      model: STRONG_MODEL,
      bibleLanguages,
      currentTranslations,
      observability,
      onToolCall: (call) => {
        recordBibleLookup(call, itemId, docId);
        // Stream the agent's progress (new tool-call/response messages) to watchers.
        writeConversation(conversationsMap, conversation);
      },
    });
    conversation.status = 'idle';
    // Fold this run's tokens into the conversation's running total (initial draft + follow-ups).
    conversation.usage = mergeUsage(conversation.usage ?? emptyUsage(), result.usage);
    writeConversation(conversationsMap, conversation);

    // A revision the reviewer asked for replaces whatever the slide had, saves included.
    const updatedTranslations: Array<{ language: string; sourceText: string; text: string; note?: string }> = [];
    const doc = await slideConversations.getDoc(docId);
    const translationsMap = doc.getMap<SlideTranslationEntry>('slideTranslations');
    doc.transact(() => {
      for (const [language, blocks] of Object.entries(result.translations)) {
        for (const block of blocks) {
          const update = { language, sourceText: block.sourceText, text: block.translatedText, note: block.note };
          updatedTranslations.push(update);
          translationsMap.set(slideTranslationKey(language, update.sourceText), {
            text: update.text,
            provenance: 'llm',
            ...(update.note && { note: update.note }),
          });
        }
      }
    });
    return res.json({ ok: true, conversation, updatedTranslations });
  } catch (err) {
    setStatusIn(conversationsMap, itemId, 'error');
    console.error('slideConversation/message failed:', err);
    if (err instanceof Error) phClient.captureException(err);
    return res.status(500).json({ ok: false, error: 'Agent run failed' });
  }
});

// Record a reviewer's manual edit as a note in the conversation, so the next follow-up has
// that context. No agent run — the edit itself is written to Yjs/library by the browser.
app.post('/api/slideConversation/note', requireWriteKey('/api/slideConversation/note'), async (req, res) => {
  const itemId = (req.body?.itemId as string | undefined)?.trim();
  const text = (req.body?.text as string | undefined)?.trim();
  const docId = (req.body?.docId as string | undefined)?.trim();
  if (!itemId || !text) {
    return res.status(400).json({ ok: false, error: 'Missing itemId or text' });
  }
  if (!docId) return res.status(400).json({ ok: false, error: 'Missing docId' });
  const conversationsMap = await slideConversations.getConversationsMap(docId);
  const updated = appendMessageTo(conversationsMap, itemId, {
    role: 'user',
    parts: [{ text }],
  });
  if (!updated) return res.status(404).json({ ok: false, error: 'No conversation' });
  return res.json({ ok: true, conversation: updated });
});

// One-click session export: fetch a session's Y-Sweet doc as an update (no live
// websocket needed) and render everything in it — notes + translations, slides +
// their translations, and the live transcript — into a single, self-contained,
// human-readable HTML page that downloads as an attachment.
app.get('/api/session/export', async (req, res) => {
  const docId = (req.query?.doc as string | undefined)?.trim();
  if (!docId) {
    return res.status(400).json({ error: 'Missing doc query parameter' });
  }
  try {
    const update = await documentManager.getDocAsUpdate(docId);
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, update);

    const data = buildSessionExport(ydoc, docId);
    const html = renderSessionHtml(data);
    ydoc.destroy();

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${sessionExportFilename(docId)}"`,
    );
    return res.send(html);
  } catch (error) {
    phClient.captureException(error);
    console.error('Session export error:', error);
    return res.status(500).json({ error: 'Failed to export session' });
  }
});

// TTS request deduplication: Map of cache key -> Promise
const ttsInFlightRequests = new Map<string, Promise<string>>();

// Voice configuration per language
const VOICE_CONFIG: Record<string, { voiceId: string; languageCode: string; model: string, voiceSettings?: ElevenLabs.VoiceSettings }> = {
  French: {
    voiceId: 'JBFqnCBsd6RMkjVDRZzb', // George
    languageCode: 'fr',
    model: 'eleven_multilingual_v2',
    voiceSettings: {
      speed: 0.9,
    }
  },
  Spanish: {
    voiceId: 'JBFqnCBsd6RMkjVDRZzb', // George
    languageCode: 'es',
    model: 'eleven_multilingual_v2',
    voiceSettings: {
      speed: 0.9,
    }
  },
};

app.post('/api/tts', ttsRateLimit, async (req, res) => {
  const { text, language } = req.body;

  if (!text || !language) {
    return res.status(400).json({ error: 'Missing text or language' });
  }

  // Only support configured languages
  if (!VOICE_CONFIG[language]) {
    return res.status(400).json({ error: `Language ${language} not supported for TTS` });
  }

  try {
    // Generate cache key
    const cacheKey = `${language}:${text}`;
    const hash = createHash('md5').update(cacheKey).digest('hex');
    const languageCode = language.toLowerCase().substring(0, 2);
    const filename = `${languageCode}-${hash}`;
    const audioPath = path.join(AUDIO_CACHE_DIR, `${filename}.mp3`);
    const textPath = path.join(AUDIO_CACHE_DIR, `${filename}.txt`);

    // Check if already cached
    try {
      await fs.access(audioPath);
      // File exists, return URL
      return res.json({ audioUrl: `/audio-cache/${filename}.mp3` });
    } catch {
      // File doesn't exist, need to generate
    }

    // Check if request is already in flight
    if (ttsInFlightRequests.has(cacheKey)) {
      console.log(`TTS request for "${text.substring(0, 50)}..." already in flight, awaiting...`);
      await ttsInFlightRequests.get(cacheKey);
      return res.json({ audioUrl: `/audio-cache/${filename}.mp3` });
    }

    // Start new TTS request with concurrency limit
    const voiceConfig = VOICE_CONFIG[language];
    const ttsPromise = ttsLimiter(async () => {
      console.log(`Generating TTS for "${text.substring(0, 50)}..." in ${language}`);

      // Call with retry on 429 errors
      const audio = await elevenLabsClient.textToSpeech.convert(voiceConfig.voiceId, {
        text,
        modelId: voiceConfig.model,
        languageCode: voiceConfig.languageCode,
        voiceSettings: voiceConfig.voiceSettings,
      }, {
        maxRetries: 3,
      });

      // Convert stream to buffer
      const chunks: Buffer[] = [];
      for await (const chunk of audio) {
        chunks.push(Buffer.from(chunk));
      }
      const audioBuffer = Buffer.concat(chunks);

      // Write audio file
      await fs.writeFile(audioPath, audioBuffer);

      // Write text file for debugging
      await fs.writeFile(textPath, text, 'utf-8');

      console.log(`TTS cached: ${filename}.mp3`);
      return `/audio-cache/${filename}.mp3`;
    });

    ttsInFlightRequests.set(cacheKey, ttsPromise);

    try {
      const audioUrl = await ttsPromise;
      return res.json({ audioUrl });
    } finally {
      ttsInFlightRequests.delete(cacheKey);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('TTS error:', message);
    return res.status(500).json({ error: 'Failed to generate speech' });
  }
});


const PORT = process.env.PORT || 8000;
app.set("port", PORT);



// Catch-all route to support React Router (client-side routing), but do not serve index.html for static asset requests
app.get('/*splat', (req, res, next) => {
  // If the request is for a file with an extension (e.g., .js, .css, .png), skip to next middleware
  if (req.path.match(/\.[a-zA-Z0-9]+$/)) {
    return next();
  }
  res.sendFile(path.join(__dirname, 'dist', 'index.html'), { headers: { 'Cache-Control': 'no-cache' } });
});

// Last middleware, after every route: Express dispatches errors *forward* from the layer
// that threw, so an error handler only ever sees the routes registered above it. This one
// used to sit up beside the static/json middleware, where it could see a malformed JSON body
// and nothing else — every API route's failures went straight to Express's default handler
// and were never reported. It captures and re-raises (`next(error)`), so the routes that
// swallow their own errors in a try/catch still report via `phClient.captureException` there;
// this covers the majority that don't.
setupExpressErrorHandler(phClient, app);

app.listen(app.get("port"), () => {
  console.log(`Server running on http://localhost:${PORT}`);
  process.off('uncaughtException', failBoot);
  process.off('unhandledRejection', failBoot);
}).on('error', (error) => {
  // EADDRINUSE and friends: never listened, same as any other boot failure.
  failBoot(error);
});

// Flush PostHog before the process exits so events queued in the 10s batch window
// aren't lost when Docker sends SIGTERM.
process.on('SIGTERM', async () => {
  await phClient.shutdown();
  process.exit(0);
});
process.on('SIGINT', async () => {
  await phClient.shutdown();
  process.exit(0);
});
