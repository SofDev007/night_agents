// Settings come only from environment variables (see SPEC.md, "Settings"). Nothing here is logged.

export interface Config {
  targetRemote: string;
  targetRepo: string;
  owner: string;
  repo: string;
  githubToken: string;
  githubApiUrl: string;
  sonarToken: string;
  sonarProjectKey: string;
  sonarApiUrl: string;
  sonarCheckName: string;
  ciCheckName: string;
  tirionBin: string;
  modelBaseUrl: string;
  model: string;
  modelFallbacks: string[];
  modelApiKey: string;
  discordWebhookUrl: string;
  stateDir: string;
  installCommand: string;
  testCommand: string;
  gatePollMs: number;
  gateTimeoutMs: number;
  waitMs: number;
  stepDelayMs: number;
  minHours: number;
  coverageBelow?: number;
}

export class ConfigError extends Error {
  readonly missing: readonly string[];
  constructor(message: string, missing: readonly string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.missing = missing;
  }
}

const REQUIRED = [
  "TARGET_REMOTE",
  "TARGET_REPO",
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "SONAR_PROJECT_KEY",
  "SONAR_CHECK_NAME",
  "CI_CHECK_NAME",
  "OMEGA_MODEL_BASE_URL",
  "OMEGA_MODEL",
] as const;

type Env = Readonly<Record<string, string | undefined>>;

function text(env: Env, name: string, fallback: string): string {
  const value = env[name];
  return value === undefined ? fallback : value;
}

function baseUrl(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

function number(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new ConfigError(`Setting ${name} must be a number of 0 or more`, [name]);
  return value;
}

/** Reads the crew's settings. Throws a ConfigError that names every missing or invalid setting. */
export function loadConfig(env: Env): Config {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new ConfigError(`Missing setting${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, missing);
  const coverageBelow = env.NIGHT_COVERAGE_BELOW?.trim() ? number(env, "NIGHT_COVERAGE_BELOW", 0) : undefined;
  if (coverageBelow !== undefined && coverageBelow > 100) {
    throw new ConfigError("Setting NIGHT_COVERAGE_BELOW must be between 0 and 100", ["NIGHT_COVERAGE_BELOW"]);
  }
  const targetRepo = env.TARGET_REPO!.trim();
  const [owner, repo, ...rest] = targetRepo.split("/");
  if (!owner || !repo || rest.length > 0) throw new ConfigError("Setting TARGET_REPO must look like owner/name", ["TARGET_REPO"]);
  return {
    targetRemote: env.TARGET_REMOTE!.trim(),
    targetRepo,
    owner,
    repo,
    githubToken: env.GITHUB_TOKEN!,
    githubApiUrl: baseUrl(text(env, "GITHUB_API_URL", "https://api.github.com")),
    sonarToken: env.SONAR_TOKEN!,
    sonarProjectKey: env.SONAR_PROJECT_KEY!.trim(),
    sonarApiUrl: baseUrl(text(env, "SONAR_API_URL", "https://sonarcloud.io")),
    sonarCheckName: env.SONAR_CHECK_NAME!,
    ciCheckName: env.CI_CHECK_NAME!,
    tirionBin: text(env, "TIRION_BIN", "tirion") || "tirion",
    modelBaseUrl: baseUrl(env.OMEGA_MODEL_BASE_URL!.trim()),
    model: env.OMEGA_MODEL!.trim(),
    modelFallbacks: text(env, "OMEGA_MODEL_FALLBACKS", "").split(",").map((s) => s.trim()).filter(Boolean),
    modelApiKey: text(env, "OMEGA_MODEL_API_KEY", ""),
    discordWebhookUrl: text(env, "DISCORD_WEBHOOK_URL", ""),
    stateDir: text(env, "NIGHT_STATE_DIR", "runs") || "runs",
    installCommand: text(env, "NIGHT_INSTALL_COMMAND", "npm ci").trim(),
    testCommand: text(env, "NIGHT_TEST_COMMAND", "npm test").trim(),
    gatePollMs: number(env, "NIGHT_GATE_POLL_MS", 15_000),
    gateTimeoutMs: number(env, "NIGHT_GATE_TIMEOUT_MS", 1_200_000),
    waitMs: number(env, "NIGHT_WAIT_MS", 60_000),
    stepDelayMs: number(env, "NIGHT_STEP_DELAY_MS", 0),
    minHours: number(env, "NIGHT_MIN_HOURS", 0),
    coverageBelow,
  };
}

/** Every secret value in the config, so writers can refuse to persist them. */
export function secretsOf(config: Config): string[] {
  return [config.githubToken, config.sonarToken, config.modelApiKey].filter((s) => s.length >= 4);
}
