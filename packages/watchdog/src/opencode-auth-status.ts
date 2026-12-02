import { join } from "node:path";
import {
  getOpenCodeAuthPath,
  getPiAuthPath,
  readKeyFromStore,
  resolveOpenCodeKey,
  summarizeOpenCodeKey,
  type OpenCodeKeySource,
  type OpenCodeStoreRemoval,
} from "../../core/src/node.ts";
import { readJsonIfExists } from "./state.ts";
import { isOpenCodeCliAvailable } from "./opencode-auth-cli.ts";

export interface ModelConfigOverride {
  provider: string;
  modelId: string;
  updatedAt: number;
}

export interface OpenCodeAuthStatus {
  configured: boolean;
  /** Which store answered: `env`, Phoenix's `auth.json`, or the pi CLI's file (#131). */
  source: OpenCodeKeySource | null;
  /** `sha256:<8 hex> len:<n>` of the winning key — never the key itself. */
  fingerprint: string | null;
  /**
   * Whether **our** store holds a key, regardless of what wins precedence. `configured` can be true
   * for a key this dashboard cannot touch (env, pi store); this is the "can Disconnect do anything"
   * answer (#140). There is deliberately no masked key on the wire (P2-1): the fingerprint already
   * identifies the credential, and a mask was eight characters of the live key on an unauthenticated
   * surface.
   */
  storeConfigured: boolean;
  /** Entry names and fingerprints a clear removed; present on a clear response only (#140 P1-1). */
  removedEntries?: OpenCodeStoreRemoval[];
  authFilePath: string;
  piAuthFilePath: string;
  /** Every store consulted, in precedence order, with what it held. */
  checked: string[];
  /** Loud operator-facing notices: nothing configured, pi fallback, env precedence, disagreement. */
  warnings: string[];
  cliAvailable: boolean;
  modelConfig: ModelConfigOverride | null;
}

export function getModelConfigPath(dataDir: string): string {
  return join(dataDir, "model-config.json");
}

export function getOpenCodeAuthStatus(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): OpenCodeAuthStatus {
  const resolution = resolveOpenCodeKey(env);
  const summary = summarizeOpenCodeKey(resolution, env);
  const modelConfig = readJsonIfExists<ModelConfigOverride>(getModelConfigPath(dataDir)) ?? null;
  const authFilePath = getOpenCodeAuthPath(env);

  return {
    configured: summary.configured,
    source: summary.source,
    fingerprint: summary.fingerprint,
    // #140 P2-1: the masked key used to send the first and last four characters of the live key to
    // `GET /api/auth/opencode`, which has no auth by default. The fingerprint identifies the same
    // credential without carrying any of it, so the mask is gone rather than merely shortened.
    storeConfigured: readKeyFromStore(authFilePath).key !== null,
    authFilePath,
    piAuthFilePath: getPiAuthPath(env),
    checked: summary.checked,
    warnings: summary.warnings,
    cliAvailable: isOpenCodeCliAvailable(),
    modelConfig,
  };
}
