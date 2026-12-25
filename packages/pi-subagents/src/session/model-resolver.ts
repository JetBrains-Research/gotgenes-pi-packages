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
  if (!modelInput) return { model: parentModel };
  if (!registry) return { error: "No model registry available." };
  const resolved = resolveModel(modelInput, registry, parentModel?.provider);
  if (typeof resolved !== "string") return { model: resolved };
  if (modelFromParams) return { error: resolved };
  return { model: parentModel };
}

/**
 * Resolve a model string to a Model instance.
 *
 * Resolution order:
 * 1. Exact `"provider/modelId"` match among available models.
 * 2. Fuzzy match, preferring `preferredProvider` (or an explicit `"provider/..."`
 *    prefix in `input` when that provider is available), falling back across all
 *    available models when the preferred provider has no match.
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
  const availableSet = new Set(all.map(m => `${m.provider}/${m.id}`.toLowerCase()));

  // 1. Exact match & strict provider scoping for "provider/modelId" queries
  const slashIdx = input.indexOf("/");
  if (slashIdx !== -1) {
    const provider = input.slice(0, slashIdx).trim();
    const modelId = input.slice(slashIdx + 1).trim();
    if (!provider || !modelId) return formatModelNotFound(input, all);

    if (availableSet.has(`${provider}/${modelId}`.toLowerCase())) {
      const found = registry.find(provider, modelId);
      if (found) return found;
    }

    const providerModels = filterByProvider(all, provider);
    if (providerModels.length > 0) {
      return (
        resolveFuzzyMatch(providerModels, modelId.toLowerCase(), registry) ??
        formatModelNotFound(input, all)
      );
    }
  }

  // 2. Fuzzy match against available models, preferring preferredProvider first
  const query = input.toLowerCase();
  const preferredMatch = preferredProvider
    ? resolveFuzzyMatch(filterByProvider(all, preferredProvider), query, registry)
    : undefined;
  return (
    preferredMatch ??
    resolveFuzzyMatch(all, query, registry) ??
    formatModelNotFound(input, all)
  );
}

function filterByProvider(models: Model<any>[], provider: string): Model<any>[] {
  const providerLower = provider.toLowerCase();
  return models.filter(m => m.provider.toLowerCase() === providerLower);
}

function resolveFuzzyMatch(
  candidates: Model<any>[],
  query: string,
  registry: ModelRegistry,
): Model<any> | undefined {
  const bestMatch = findBestFuzzyMatch(candidates, query);
  return bestMatch ? registry.find(bestMatch.provider, bestMatch.id) : undefined;
}

function formatModelNotFound(input: string, all: Model<any>[]): string {
  const modelList = all
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models:\n${modelList}`;
}

interface ParsedModelVersion {
  version: number[];
  date: number | undefined;
}

interface ScoredCandidate {
  model: Model<any>;
  tier: number;
  parsed: ParsedModelVersion;
  idLength: number;
}
/**
 * Score each candidate model by match tier (exact id > id/full substring > name
 * substring > multi-part), breaking ties by parsed numeric version, date recency
 * (preferring undated rolling aliases over dated snapshots at the same version,
 * and dated entries over unversioned IDs), shorter base id, and registry order.
 */
function findBestFuzzyMatch(all: Model<any>[], query: string): Model<any> | undefined {
  let best: ScoredCandidate | undefined;

  for (const model of all) {
    const tier = matchTier(model, query);
    if (tier === 0) continue;

    const candidate: ScoredCandidate = {
      model,
      tier,
      parsed: parseModelVersion(model.id),
      idLength: model.id.length,
    };

    if (!best || compareCandidates(candidate, best) > 0) {
      best = candidate;
    }
  }

  return best?.model;
}

function matchTier(model: Model<any>, query: string): number {
  const id = model.id.toLowerCase();
  const name = model.name.toLowerCase();
  const provider = model.provider.toLowerCase();
  const full = `${provider}/${id}`;

  if (id === query || full === query) return 4;
  if (id.includes(query) || full.includes(query)) return 3;
  if (name.includes(query)) return 2;
  if (
    query
      .split(/[\s\-/]+/)
      .every(part => id.includes(part) || name.includes(part) || provider.includes(part))
  ) {
    return 1;
  }
  return 0;
}

function compareCandidates(a: ScoredCandidate, b: ScoredCandidate): number {
  if (a.tier !== b.tier) return a.tier - b.tier;

  const recencyDiff = compareModelRecency(a.parsed, b.parsed);
  if (recencyDiff !== 0) return recencyDiff;

  // Prefer tighter base id (e.g. "gpt-5.4" over "gpt-5.4-mini") on version ties.
  return b.idLength - a.idLength;
}

function compareModelRecency(a: ParsedModelVersion, b: ParsedModelVersion): number {
  const versionDiff = compareVersions(a.version, b.version);
  if (versionDiff !== 0) return versionDiff;

  if (a.date !== undefined && b.date !== undefined) {
    return a.date - b.date;
  }

  if (a.date !== b.date) {
    const aIsDated = a.date !== undefined;
    // At the same explicit version (e.g. claude-haiku-4-5 vs claude-haiku-4-5-20251001),
    // prefer the undated rolling alias; for unversioned ids, prefer the dated entry.
    if (a.version.length > 0) return aIsDated ? -1 : 1;
    return aIsDated ? 1 : -1;
  }

  return 0;
}

function compareVersions(a: number[], b: number[]): number {
  const aHas = a.length > 0;
  const bHas = b.length > 0;
  if (aHas !== bHas) return aHas ? 1 : -1;

  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const ISO_DATE_RE = /(?:^|[-_./])((?:19|20)\d{2})-(\d{2})-(\d{2})(?=$|[-_./:])/;
const COMPACT_DATE_RE = /(?:^|[-_./])((?:19|20)\d{2})(\d{2})(\d{2})(?=$|[-_./:])/;
const MONTH_YEAR_RE = /(?:^|[-_./])(0[1-9]|1[0-2])-((?:19|20)\d{2})(?=$|[-_./:])/;
const VERSION_RE = /(?<!\d)\d+(?!\d|[bkm](?:$|[^a-z0-9]))(?:[.-]\d+(?!\d|[a-z]))*/;

function parseModelVersion(modelId: string): ParsedModelVersion {
  const lower = modelId.toLowerCase();
  const bareId = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const { date, stripped } = extractDate(bareId);

  const versionMatch = VERSION_RE.exec(stripped);
  const version = versionMatch ? versionMatch[0].split(/[.-]/).map(Number) : [];

  return { version, date };
}

function extractDate(bareId: string): { date: number | undefined; stripped: string } {
  const isoMatch = ISO_DATE_RE.exec(bareId);
  if (isoMatch) {
    return {
      date: Number(`${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`),
      stripped: bareId.replace(ISO_DATE_RE, ""),
    };
  }
  const compactMatch = COMPACT_DATE_RE.exec(bareId);
  if (compactMatch) {
    return {
      date: Number(`${compactMatch[1]}${compactMatch[2]}${compactMatch[3]}`),
      stripped: bareId.replace(COMPACT_DATE_RE, ""),
    };
  }
  const monthYearMatch = MONTH_YEAR_RE.exec(bareId);
  if (monthYearMatch) {
    return {
      date: Number(`${monthYearMatch[2]}${monthYearMatch[1]}00`),
      stripped: bareId.replace(MONTH_YEAR_RE, ""),
    };
  }
  return { date: undefined, stripped: bareId };
}
