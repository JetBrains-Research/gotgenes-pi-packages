/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 */
import type { Model } from "@earendil-works/pi-ai";

export interface ModelRegistry {
  find(provider: string, modelId: string): Model<any> | undefined;
  getAll(): Model<any>[];
  getAvailable?(): Model<any>[];
}

/** Successful model resolution — `model` is the resolved or inherited model instance. */
export interface ModelResolutionResult {
  model: Model<any> | undefined;
  error?: undefined;
}

/** Failed model resolution when the model was user-specified (params) — surface the error. */
export interface ModelResolutionError {
  model?: undefined;
  error: string;
}

/** Discriminated union returned by `resolveInvocationModel`. */
export type ModelResolution = ModelResolutionResult | ModelResolutionError;

/**
 * Resolve the effective model for an agent invocation.
 *
 * Encapsulates the three-branch fallback policy used in `Agent.execute`:
 * 1. No `modelInput` → inherit `parentModel`.
 * 2. `modelInput` resolves → return the resolved model.
 * 3. `modelInput` fails:
 *    - `modelFromParams` true  → return `{ error }` so the caller can surface it.
 *    - `modelFromParams` false → silent fallback to `parentModel`.
 *
 * `modelFromParams` reports which side supplied the winning string, not merely whether
 * the caller passed one — a caller whose value an agent's `locked:` frontmatter discarded
 * did not win, so its typo is not the string being resolved here.
 */
export function resolveInvocationModel(
  parentModel: Model<any> | undefined,
  modelInput: string | undefined,
  modelFromParams: boolean,
  registry: ModelRegistry | undefined,
): ModelResolution {
  const trimmed = modelInput?.trim();
  if (!trimmed) return { model: parentModel };
  if (!registry) return { error: "No model registry available." };
  const resolved = resolveModel(trimmed, registry, parentModel?.provider);
  if (typeof resolved !== "string") return { model: resolved };
  if (modelFromParams) return { error: resolved };
  return { model: parentModel };
}

/**
 * Resolve a model string to a Model instance.
 *
 * Resolution order:
 * 1. Reject empty or delimiter-only queries and malformed `"provider/"` / `"/model"` inputs.
 * 2. For slash-delimited queries (`"a/b"`):
 *    a. Exact `"provider/modelId"` match among available models (case-insensitive).
 *    b. Exact bare `model.id` match (preferring `preferredProvider`, preserving
 *       OpenRouter-style IDs like `"anthropic/claude-sonnet-5.5"`).
 *    c. If the prefix matches an available provider, scope fuzzy matching strictly
 *       to that provider (returning a provider-scoped error on miss).
 *    d. Otherwise, if `preferredProvider` is set, allow fuzzy matching only against
 *       `preferredProvider` models whose bare `id` starts with `"<prefix>/"`;
 *       otherwise fail rather than leaking across providers.
 * 3. For bare queries: fuzzy match against non-virtual available models (preferring
 *    `preferredProvider` when supplied, falling back across all available models).
 *
 * Returns the Model on success, or an error message string on failure.
 */
export function resolveModel(
  input: string,
  registry: ModelRegistry,
  preferredProvider?: string,
): Model<any> | string {
  // Available models (those with auth configured)
  const all = registry.getAvailable?.() ?? registry.getAll();
  const trimmed = input.trim();
  if (!trimmed) return formatModelNotFound(input, all);

  const lowerInput = trimmed.toLowerCase();
  const preferredLower = preferredProvider?.toLowerCase();

  // 1. Slash-delimited queries: exact match, exact bare ID, then strict provider scoping
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    const provider = trimmed.slice(0, slashIdx).trim();
    const modelId = trimmed.slice(slashIdx + 1).trim();
    if (!provider || !modelId) return formatModelNotFound(input, all);

    const exactFull = findExactFullModel(all, `${provider}/${modelId}`.toLowerCase());
    if (exactFull) {
      return registry.find(exactFull.provider, exactFull.id) ?? exactFull;
    }

    // Check exact bare model.id on preferredProvider before provider-prefix splitting
    // so OpenRouter bare IDs (e.g. "anthropic/claude-sonnet-5.5") stay on preferredProvider.
    if (preferredLower) {
      const exactPreferredBare = findExactBareModelId(filterByProvider(all, preferredLower), lowerInput);
      if (exactPreferredBare) {
        return registry.find(exactPreferredBare.provider, exactPreferredBare.id) ?? exactPreferredBare;
      }
    }

    const providerModels = filterByProvider(all, provider);
    if (providerModels.length > 0) {
      return (
        resolveFuzzyMatch(providerModels, modelId.toLowerCase(), registry, { scopedToProvider: true }) ??
        formatScopedModelNotFound(input, provider, providerModels)
      );
    }

    if (preferredLower) {
      const prefixLower = `${provider.toLowerCase()}/`;
      const slashCandidates = filterByProvider(all, preferredLower).filter(m =>
        m.id.toLowerCase().startsWith(prefixLower),
      );
      if (slashCandidates.length > 0) {
        return (
          resolveFuzzyMatch(slashCandidates, lowerInput, registry) ??
          formatModelNotFound(input, all)
        );
      }
    }

    const exactBare = findExactBareModelId(all, lowerInput);
    if (exactBare) {
      return registry.find(exactBare.provider, exactBare.id) ?? exactBare;
    }

    return formatModelNotFound(input, all);
  }

  // 2. Bare query: fuzzy match against available models, preferring preferredProvider first
  if (preferredLower) {
    const preferredModels = filterByProvider(all, preferredLower);
    const preferredMatch = resolveFuzzyMatch(preferredModels, lowerInput, registry);
    if (preferredMatch) return preferredMatch;
  }

  return (
    resolveFuzzyMatch(all, lowerInput, registry) ??
    formatModelNotFound(input, all)
  );
}

const VIRTUAL_MODEL_API = "pi-virtual";

function findExactFullModel(all: Model<any>[], fullLower: string): Model<any> | undefined {
  const byFull = new Map<string, Model<any>>();
  for (const m of all) {
    const key = `${m.provider}/${m.id}`.toLowerCase();
    if (!byFull.has(key)) byFull.set(key, m);
  }
  return byFull.get(fullLower);
}

function findExactBareModelId(all: Model<any>[], idLower: string): Model<any> | undefined {
  const byId = new Map<string, Model<any>>();
  for (const m of all) {
    const key = m.id.toLowerCase();
    if (!byId.has(key)) byId.set(key, m);
  }
  return byId.get(idLower);
}

function filterByProvider(models: Model<any>[], provider: string): Model<any>[] {
  const providerLower = provider.toLowerCase();
  return models.filter(m => m.provider.toLowerCase() === providerLower);
}

interface FuzzyMatchOptions {
  readonly scopedToProvider?: boolean;
}

function resolveFuzzyMatch(
  candidates: Model<any>[],
  query: string,
  registry: ModelRegistry,
  options?: FuzzyMatchOptions,
): Model<any> | undefined {
  const bestMatch = findBestFuzzyMatch(candidates, query, options);
  return bestMatch ? (registry.find(bestMatch.provider, bestMatch.id) ?? bestMatch) : undefined;
}

function formatModelNotFound(input: string, all: Model<any>[]): string {
  const modelList = all
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models:\n${modelList}`;
}

function formatScopedModelNotFound(input: string, provider: string, providerModels: Model<any>[]): string {
  const modelList = providerModels
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models for provider "${provider}":\n${modelList}`;
}

/**
 * Score each non-virtual candidate model — prefer exact id match > id contains >
 * name contains > multi-part token match — and return the best match at or above
 * the acceptance threshold (20), or undefined if nothing scores high enough.
 */
function findBestFuzzyMatch(
  all: Model<any>[],
  query: string,
  options: FuzzyMatchOptions = {},
): Model<any> | undefined {
  const parts = query.split(/[\s\-/]+/).filter(Boolean);
  if (parts.length === 0) return undefined;

  const allowFullMatch = !options.scopedToProvider && query.includes("/");
  let bestMatch: Model<any> | undefined;
  let bestScore = 0;

  for (const m of all) {
    if (m.api === VIRTUAL_MODEL_API) continue;

    const id = m.id.toLowerCase();
    const name = m.name.toLowerCase();
    const providerLower = m.provider.toLowerCase();
    const full = `${providerLower}/${id}`;

    let score = 0;
    if (id === query || (allowFullMatch && full === query)) {
      score = 100; // exact
    } else if (id.includes(query) || (allowFullMatch && full.includes(query))) {
      score = 60 + (query.length / id.length) * 30; // substring, prefer tighter matches
    } else if (name.includes(query)) {
      score = 40 + (query.length / name.length) * 20;
    } else if (
      parts.length > 1 &&
      parts.some(part => id.includes(part) || name.includes(part)) &&
      parts.every(part =>
        options.scopedToProvider
          ? id.includes(part) || name.includes(part)
          : id.includes(part) || name.includes(part) || providerLower.includes(part),
      )
    ) {
      score = 20; // all parts present across model (and provider when unscoped)
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }

  return bestScore >= 20 ? bestMatch : undefined;
}
