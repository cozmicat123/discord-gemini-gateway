// Deterministic guild custom emoji + Unicode reaction validator.
const SINGLE_UNICODE_EMOJI_RE =
  /^(?:[\p{Extended_Pictographic}\u2600-\u27BF\u{1F1E6}-\u{1F1FF}](?:\uFE0F|\u200D[\p{Extended_Pictographic}\u2600-\u27BF]|[\u{1F3FB}-\u{1F3FF}])*)$/u;

export class EmojiValidator {
  constructor({ reactCooldownMs = 15000 } = {}) {
    this.reactCooldownMs = reactCooldownMs;
    this.guilds = new Map(); // guildId -> Map(name -> id)
    this.lowerMap = new Map(); // guildId -> Map(name.toLowerCase() -> { name, id })
    this.usage = new Map(); // guildId -> Map(name -> count)
    this.lastReactAt = new Map(); // channelId -> ts
  }

  hasGuild(guildId) {
    return Boolean(guildId && this.guilds.has(guildId));
  }

  // Only static, role-unrestricted, available guild emojis usable without Nitro.
  loadGuild(guildId, list) {
    if (!guildId) return;
    const byName = new Map();
    const byLower = new Map();
    for (const e of list || []) {
      if (!e?.id || !e.name || e.available === false || e.animated || e.roles?.length) continue;
      byName.set(e.name, e.id);
      if (!byLower.has(e.name.toLowerCase())) {
        byLower.set(e.name.toLowerCase(), { name: e.name, id: e.id });
      }
    }
    this.guilds.set(guildId, byName);
    this.lowerMap.set(guildId, byLower);
  }

  noteMessage(guildId, rawText) {
    if (!guildId || !rawText) return;
    for (const m of String(rawText).matchAll(/<a?:([A-Za-z0-9_]+):\d+>/g)) {
      let counts = this.usage.get(guildId);
      if (!counts) {
        counts = new Map();
        this.usage.set(guildId, counts);
      }
      counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
  }

  shortlist(guildId, max = 16) {
    if (!guildId || max <= 0) return [];
    const known = this.guilds.get(guildId);
    if (!known || known.size === 0) return [];
    const counts = this.usage.get(guildId) || new Map();
    return [...known.keys()]
      .sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b))
      .slice(0, max);
  }

  _lookup(guildId, rawName) {
    if (!guildId || !rawName) return null;
    const exactId = this.guilds.get(guildId)?.get(rawName);
    if (exactId) return { name: rawName, id: exactId };
    return this.lowerMap.get(guildId)?.get(rawName.toLowerCase()) || null;
  }

  // Deterministically resolves valid guild :name: / <:name:id> and strips invalid custom emoji markup.
  validateReplyText(text, guildId) {
    const raw = String(text || "");
    if (!raw) return "";
    const out = raw.replace(
      /<a?:([A-Za-z0-9_]{2,32}):\d+>|(?<![A-Za-z0-9_:<]):([A-Za-z0-9_]{2,32}):(?![A-Za-z0-9_>])/g,
      (_match, markupName, colonName) => {
        const name = markupName || colonName;
        const found = this._lookup(guildId, name);
        return found ? `<:${found.name}:${found.id}>` : "";
      }
    );
    return out
      .replace(/[ \t]{2,}/g, " ")
      .replace(/ +([.,!?])(?=\s|$)/g, "$1")
      .trim();
  }

  // Returns Discord REST reaction identifier ("name:id" or single Unicode emoji) or null.
  validateReaction(value, guildId, channelId = null, { now = Date.now(), ignoreCooldown = false } = {}) {
    if (!value) return null;
    const cleaned = String(value).trim();
    if (!cleaned) return null;

    let key = null;
    const stripped = cleaned.replace(/^<a?:|:\d+>$|^:|:$/g, "");
    const found = this._lookup(guildId, stripped);
    if (found) {
      key = `${found.name}:${found.id}`;
    } else if (SINGLE_UNICODE_EMOJI_RE.test(cleaned)) {
      key = cleaned;
    }

    if (!key) return null;
    if (!ignoreCooldown && channelId && this.reactCooldownMs > 0) {
      const last = this.lastReactAt.get(channelId);
      if (last !== undefined && now - last < this.reactCooldownMs) return null;
    }
    if (channelId && !ignoreCooldown) {
      this.lastReactAt.set(channelId, now);
    }
    return key;
  }
}
