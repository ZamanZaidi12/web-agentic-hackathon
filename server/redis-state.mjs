// Saves each ticket site's state (TicketStore.toState()) in Redis over Upstash's REST
// API, for the Vercel function, where no file survives between requests. Plain fetch,
// no npm package.
//
// Each save carries the version it read. A Lua script writes only when the stored
// version is still that one, so two requests at once cannot overwrite each other's hold
// or booking: the loser reads again and retries (api/ticket.js).
//
// The URL and token come from the environment: KV_REST_API_URL and KV_REST_API_TOKEN,
// which the Upstash integration on Vercel sets, or UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN.

const SAVE_IF_UNCHANGED = `
if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[3])
return 1`;

export class RedisState {
  /**
   * The store the environment names, or null when it names none.
   */
  static fromEnv(env = process.env, prefix = "planlock") {
    const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
    const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
    return url && token ? new RedisState(url, token, prefix) : null;
  }

  constructor(url, token, prefix) {
    this.url = url.replace(/\/$/, "");
    this.token = token;
    this.prefix = prefix;
  }

  async command(...args) {
    const response = await fetch(this.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) throw new Error(`Redis: ${data.error || response.status}`);
    return data.result;
  }

  keys(site) {
    return [`${this.prefix}:${site}:state`, `${this.prefix}:${site}:version`];
  }

  /**
   * :return: { state, version }: the saved state (null when none) and its version.
   */
  async load(site) {
    const [state, version] = await this.command("MGET", ...this.keys(site));
    return { state: state ? JSON.parse(state) : null, version: version || "0" };
  }

  /**
   * Save when the stored version is still `version`.
   *
   * :return: True when saved, false when another request saved first.
   */
  async save(site, version, state) {
    const next = String(Number(version) + 1);
    const done = await this.command("EVAL", SAVE_IF_UNCHANGED, "2", ...this.keys(site), version, JSON.stringify(state), next);
    return Number(done) === 1;
  }
}

/**
 * The same interface in this process's memory: for running the function without Redis.
 * State then lasts only as long as one server instance, so holds can vanish.
 */
export class MemoryState {
  constructor() {
    this.data = new Map();
  }

  async load(site) {
    const saved = this.data.get(site);
    return saved ? { state: JSON.parse(saved.state), version: saved.version } : { state: null, version: "0" };
  }

  async save(site, version, state) {
    if ((this.data.get(site)?.version || "0") !== version) return false;
    this.data.set(site, { state: JSON.stringify(state), version: String(Number(version) + 1) });
    return true;
  }
}
