// Deterministic guild custom emoji + Unicode reaction validator with context-aware shortlisting.
const GRAPHEME_SEG = new Intl.Segmenter("en", { granularity: "grapheme" });
const EMOJI_GLYPH_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u;
const PLAIN_WORD_RE = /[A-Za-z]/;

function isSingleUnicodeEmoji(str) {
  const s = String(str || "").trim();
  if (!s || s.length > 32 || /\s/.test(s) || PLAIN_WORD_RE.test(s)) return false;
  const segs = [...GRAPHEME_SEG.segment(s)];
  if (segs.length !== 1) return false;
  return EMOJI_GLYPH_RE.test(segs[0].segment);
}

function tokenizeEmojiName(name) {
  const split = String(name || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-\d]+/g, " ")
    .toLowerCase();
  const toks = split.split(/\s+/).filter((t) => t.length >= 3);
  const full = String(name || "").toLowerCase();
  if (full.length >= 2 && !toks.includes(full)) toks.push(full);
  return toks;
}

function extractContextWords(contextText) {
  if (!contextText) return new Set();
  const words = String(contextText)
    .toLowerCase()
    .replace(/[^a-z0-9_\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  return new Set(words);
}

export class EmojiValidator {
  constructor({ reactCooldownMs = 45000 } = {}) {
    this.reactCooldownMs = reactCooldownMs;
    this.guilds = new Map(); // guildId -> Map(name -> id)
    this.lowerMap = new Map(); // guildId -> Map(name.toLowerCase() -> { name, id })
    this.tokens = new Map(); // guildId -> Map(name -> string[])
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
    const byTokens = new Map();
    for (const e of list || []) {
      if (!e?.id || !e.name || e.available === false || e.animated || e.roles?.length) continue;
      byName.set(e.name, e.id);
      byTokens.set(e.name, tokenizeEmojiName(e.name));
      if (!byLower.has(e.name.toLowerCase())) {
        byLower.set(e.name.toLowerCase(), { name: e.name, id: e.id });
      }
    }
    this.guilds.set(guildId, byName);
    this.lowerMap.set(guildId, byLower);
    this.tokens.set(guildId, byTokens);
  }

  _bumpUsage(guildId, name) {
    if (!guildId || !name) return;
    let counts = this.usage.get(guildId);
    if (!counts) {
      counts = new Map();
      this.usage.set(guildId, counts);
    }
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  noteMessage(guildId, rawText) {
    if (!guildId || !rawText) return;
    for (const m of String(rawText).matchAll(/<a?:([A-Za-z0-9_]+):\d+>/g)) {
      this._bumpUsage(guildId, m[1]);
    }
  }

  noteReaction(guildId, emoji) {
    if (!guildId || !emoji?.id || !emoji?.name) return;
    this._bumpUsage(guildId, emoji.name);
  }

  // Context-aware ranking: prioritizes emoji names matching active chat words, then server usage, then full palette.
  shortlist(guildId, max = 48, contextText = "") {
    if (!guildId || max <= 0) return [];
    const known = this.guilds.get(guildId);
    if (!known || known.size === 0) return [];
    const counts = this.usage.get(guildId) || new Map();
    const tokMap = this.tokens.get(guildId) || new Map();
    const ctxWords = extractContextWords(contextText);

    const scored = [];
    for (const name of known.keys()) {
      let contextScore = 0;
      if (ctxWords.size > 0) {
        const toks = tokMap.get(name) || [];
        for (const t of toks) {
          if (ctxWords.has(t)) {
            contextScore += 10;
          } else if (t.length >= 4) {
            for (const w of ctxWords) {
              if (w.length >= 4 && (w.includes(t) || t.includes(w))) {
                contextScore += 5;
                break;
              }
            }
          }
        }
      }
      const useScore = Math.min(8, counts.get(name) || 0);
      scored.push({ name, score: contextScore + useScore, contextScore, useScore });
    }

    scored.sort(
      (a, b) =>
        b.contextScore - a.contextScore ||
        b.useScore - a.useScore ||
        a.name.localeCompare(b.name)
    );
    return scored.slice(0, max).map((s) => s.name);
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
    } else if (isSingleUnicodeEmoji(cleaned)) {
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
