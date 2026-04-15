/**
 * xTrac Model Router — Weighted Multi-Dimension Scoring (v6.0)
 *
 * Routes prompts to the optimal model using a 15-dimension weighted scorer.
 * No hardcoded industry patterns — works for any domain, any language.
 *
 * Three tiers:
 *   LIGHT  (score < 0.0)  → primary config model (MiniMax M2.5 — cost-optimized)
 *   MEDIUM (0.0 – 0.35)   → sonnetModel (Sonnet — multi-step, analysis)
 *   HEAVY  (score > 0.35)  → sonnetModel (Sonnet — complex reasoning)
 *   Opus                   → user-selected only, never auto-routed
 *
 * Inspired by iblai-openclaw-router's 14-dimension approach.
 * Uses OpenClaw's native `before_model_resolve` hook — <1ms, no external calls.
 *
 * The before_model_resolve hook receives a preprocessed prompt that may include:
 *   - Timestamp prefix, inbound context JSON, media notes, thread context
 * extractUserMessage() strips these to recover the raw user text for scoring.
 */

// Track 3 — inline the minimal OpenClawPluginDefinition shape this plugin
// actually uses, so the plugin has zero fork-core imports and can be
// relocated to ClawHub without waiting for a plugin-sdk type export.
// Kept intentionally narrow: only the fields the `plugin` object below
// populates. When the upstream plugin-sdk starts exporting this type
// publicly, switch the import back.
type OpenClawPluginDefinition = {
  id: string;
  name: string;
  version: string;
  description?: string;
  register: (api: {
    on: (event: string, handler: (...args: unknown[]) => unknown, opts?: { priority?: number; name?: string }) => void;
    registerGatewayMethod: (method: string, handler: (req: unknown) => unknown) => void;
    [key: string]: unknown;
  }) => void | Promise<void>;
};

// ── Prompt extraction (unchanged from v5) ──────────────────────────────────

function extractUserMessage(prompt: string): string {
  let text = (prompt ?? "").trim();
  if (!text) {
    return "";
  }

  text = text
    .replace(/^\[(?:media attached|Attached file|User sent media)[^\]]*\][\s\S]*?(?=\S)/gi, "")
    .trim();
  text = text.replace(/^To send an image back,[^\n]*\n?/i, "").trim();
  text = text.replace(/^\[Thread (?:history|starter) - for context\]\s*[\s\S]*?\n\n/i, "").trim();
  text = text
    .replace(
      /^(?:(?:[\w\s]+\(untrusted[^)]*\)|Chat history[^:]*|Conversation info[^:]*|Sender[^:]*|Thread starter[^:]*|Replied message[^:]*|Forwarded message[^:]*):\s*```json\s*[\s\S]*?```\s*)+/gi,
      "",
    )
    .trim();
  text = text.replace(
    /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}[^\]]*\]\s*/i,
    "",
  );

  return text.trim();
}

// ── 15-Dimension Weighted Complexity Scorer ─────────────────────────────────
//
// Each dimension extracts a signal from the text and returns a value [0..1].
// Weights are tuned so that simple messages score negative and complex ones
// score above the tier boundaries. Bias: stay on the cheap model.

interface ScoredResult {
  score: number;
  dimensions: Record<string, number>;
  tier: "light" | "medium" | "heavy";
}

const DIMENSIONS: {
  name: string;
  weight: number;
  extract: (text: string, words: string[]) => number;
}[] = [
  // ── Negative signals (push toward LIGHT) ──
  {
    name: "greeting",
    weight: -0.6,
    extract: (text) =>
      /^(?:hi|hey|hello|yo|sup|hola|thanks?|thank you|thx|ok(?:ay)?|yes|no|yep|nope|sure|got it|cool|nice|great|good|fine|alright|bye|goodbye|see ya|later|g[nm]|good (?:morning|night|evening)|how are you|what's up|how's it going|tell me a joke)\s*[.!?]*$/i.test(
        text.trim(),
      )
        ? 1
        : 0,
  },
  {
    name: "shortMessage",
    weight: -0.15,
    extract: (_text, words) => (words.length <= 4 ? 1 : words.length <= 8 ? 0.3 : 0),
  },
  {
    name: "simpleRelay",
    weight: -0.2,
    extract: (text) =>
      /^(?:send|forward|share|post|tell|remind|notify|ping)\b/i.test(text.trim()) &&
      text
        .trim()
        .split(/[.!?]+/)
        .filter((s) => s.trim().length > 5).length <= 1
        ? 1
        : 0,
  },

  // ── Positive signals (push toward MEDIUM/HEAVY) ──
  {
    name: "wordCount",
    weight: 0.15,
    extract: (_text, words) => Math.min(words.length / 100, 1),
  },
  {
    name: "sentenceCount",
    weight: 0.2,
    extract: (text) => {
      const sentences = text.split(/[.!?]+/).filter((s) => s.trim().length > 10);
      return Math.min(sentences.length / 6, 1);
    },
  },
  {
    name: "questionCount",
    weight: 0.15,
    extract: (text) => {
      const q = (text.match(/\?/g) || []).length;
      return Math.min(Math.max(q - 1, 0) / 3, 1);
    },
  },
  {
    name: "listItems",
    weight: 0.25,
    extract: (text) => {
      const items = (text.match(/(?:^|\n)\s*(?:\d+[.)]\s|[-*•]\s)/g) || []).length;
      return Math.min(items / 5, 1);
    },
  },
  {
    name: "codePresence",
    weight: 0.3,
    extract: (text) => (/```[\s\S]*?```/.test(text) ? 1 : /`[^`]+`/.test(text) ? 0.4 : 0),
  },
  {
    name: "reasoningMarkers",
    weight: 0.2,
    extract: (text) => {
      const markers = text.match(
        /\b(?:analyze|compare|evaluate|investigate|because|therefore|however|although|reasoning|trade.?off|pros?\s+(?:and|&)\s+cons?|implications?|consequen\w*|correlat\w*)\b/gi,
      );
      return Math.min((markers || []).length / 4, 1);
    },
  },
  {
    name: "technicalTerms",
    weight: 0.2,
    extract: (text) => {
      const terms = text.match(
        /\b(?:api|endpoints?|databases?|schemas?|migrations?|kubernetes|docker|pipelines?|microservices?|infrastructure|algorithms?|authentication|authorization|encryption|protocols?|latency|throughput|deployments?|repositor\w*|architecture|sql|nosql|graphql|webhooks?|oauth|jwt|ssl|tls|cdn|dns|tcp|http|regex|cron)\b/gi,
      );
      return Math.min((terms || []).length / 5, 1);
    },
  },
  {
    name: "multiStepMarkers",
    weight: 0.25,
    extract: (text) => {
      const markers = text.match(
        /\b(?:then|after that|next|finally|step\s*\d|first|second|third|phase|stage|followed by|once .+ is done|for each|for every)\b/gi,
      );
      return Math.min((markers || []).length / 4, 1);
    },
  },
  {
    name: "mathCalculation",
    weight: 0.15,
    extract: (text) => {
      const markers = text.match(
        /\b(?:calculate|compute|sum|average|total|percentage|ratio|forecast|estimate|budget|revenue|profit|margin|roi|p&l|balance.?sheet|reconcil\w*)\b/gi,
      );
      return Math.min((markers || []).length / 3, 1);
    },
  },
  {
    name: "coordinationScope",
    weight: 0.2,
    extract: (text) => {
      const markers = text.match(
        /\b(?:all\s+departments?|company.?wide|organization|across\s+teams?|cross.?functional|coordinate|orchestrate|consolidate|every\s+(?:team|department|agent))\b/gi,
      );
      return Math.min((markers || []).length / 2, 1);
    },
  },
  {
    name: "legalCompliance",
    weight: 0.2,
    extract: (text) => {
      const markers = text.match(
        /\b(?:contracts?|agreements?|compliance|regulations?|policy|legal|liability|clause|nda|sla|gdpr|hipaa|audit|due.?diligence|terms|warranty|indemnit\w*)\b/gi,
      );
      return Math.min((markers || []).length / 3, 1);
    },
  },
  {
    name: "batchScope",
    weight: 0.15,
    extract: (text, words) =>
      /\b(?:for (?:each|every|all)|every single|each of the|all (?:the|of the|our))\b/i.test(
        text,
      ) && words.length > 15
        ? 1
        : 0,
  },
];

// Tier boundaries (tuned via sigmoid-like mapping)
const BOUNDARY_LIGHT_MEDIUM = 0.0;
const BOUNDARY_MEDIUM_HEAVY = 0.35;

function scoreComplexity(text: string): ScoredResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { score: -1, dimensions: {}, tier: "light" };
  }

  const words = trimmed.split(/\s+/).filter((w) => w.length > 0);
  const dimensions: Record<string, number> = {};
  let score = 0;

  for (const dim of DIMENSIONS) {
    const raw = dim.extract(trimmed, words);
    const clamped = Math.max(0, Math.min(1, raw));
    dimensions[dim.name] = clamped;
    score += clamped * dim.weight;
  }

  let tier: "light" | "medium" | "heavy";
  if (score < BOUNDARY_LIGHT_MEDIUM) {
    tier = "light";
  } else if (score <= BOUNDARY_MEDIUM_HEAVY) {
    tier = "medium";
  } else {
    tier = "heavy";
  }

  return { score, dimensions, tier };
}

// ── Plugin Definition ───────────────────────────────────────────────────────

const plugin: OpenClawPluginDefinition = {
  id: "xtrac-model-router",
  name: "xTrac Model Router",
  description:
    "15-dimension weighted scorer routes prompts to optimal model. Works for any industry.",
  version: "6.0.0",

  register(api) {
    const config = (api.pluginConfig ?? {}) as {
      sonnetModel?: string;
      enabled?: boolean;
    };

    if (config.enabled === false) {
      return;
    }

    const rawSonnet = config.sonnetModel || "anthropic/claude-sonnet-4-6";
    if (!rawSonnet) {
      api.logger.warn("xtrac-model-router: no sonnetModel configured, plugin inactive");
      return;
    }

    function splitModel(raw: string) {
      const idx = raw.indexOf("/");
      return {
        provider: idx > 0 ? raw.slice(0, idx) : undefined,
        model: idx > 0 ? raw.slice(idx + 1) : raw,
      };
    }

    const sonnet = splitModel(rawSonnet);

    api.on(
      "before_model_resolve",
      (event) => {
        const raw = event.prompt;
        const text = extractUserMessage(raw);
        const result = scoreComplexity(text);
        const score = result?.score ?? 0;

        if (result.tier === "light") {
          api.logger.debug?.(`model-router: primary (score=${score.toFixed(3)})`);
          return undefined;
        }

        // MEDIUM and HEAVY both upgrade to Sonnet (Opus is user-selected only)
        api.logger.info(`model-router: → sonnet (${result.tier}, score=${score.toFixed(3)})`);
        return {
          modelOverride: sonnet.model,
          ...(sonnet.provider ? { providerOverride: sonnet.provider } : {}),
        };
      },
      { priority: 100 },
    );

    api.registerGatewayMethod("model-router.check", ({ params, respond }) => {
      const rawMessage = (params as { message?: string }).message ?? "";
      const message = extractUserMessage(rawMessage);
      const result = scoreComplexity(message);

      respond(true, {
        tier: result.tier,
        score: result.score,
        dimensions: result.dimensions,
        extracted: message,
      });
    });

    api.logger.info(
      `xtrac-model-router v6: active (weighted scorer), sonnet=${sonnet.provider ? sonnet.provider + "/" : ""}${sonnet.model}`,
    );
  },
};

export default plugin;
