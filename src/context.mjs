import { extractImageAttachments } from "./vision.mjs";

const MAX_STORED_PER_CHANNEL = 96;
const MAX_PARTICIPANTS_PER_CHANNEL = 80;

function isRealName(s) {
  return Boolean(s && s !== "null" && String(s).trim().length > 0);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateText(text, maxChars) {
  const s = String(text || "").trim();
  if (!maxChars || s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function toCleanHandle(userObj, memberObj = null) {
  if (isRealName(userObj?.username)) return userObj.username.trim();
  if (isRealName(userObj?.global_name)) return userObj.global_name.trim().replace(/\s+/g, "_");
  if (isRealName(memberObj?.nick)) return memberObj.nick.trim().replace(/\s+/g, "_");
  return userObj?.id ? String(userObj.id) : "user";
}

export function resolveAuthorHandle(msg) {
  return toCleanHandle(msg?.author, msg?.member);
}

export function normalizeDiscordText(
  rawContent,
  msg,
  selfUserId,
  { participants = null, maxChars = 800, selfHandle = null } = {}
) {
  let text = String(rawContent || "").trim();
  if (!text) return "";

  const mentionMap = new Map();
  if (participants) {
    for (const u of participants.values()) {
      if (u?.id && u?.handle) mentionMap.set(u.id, u.handle);
    }
  }
  if (Array.isArray(msg?.mentions)) {
    for (const u of msg.mentions) {
      if (!u?.id) continue;
      mentionMap.set(u.id, toCleanHandle(u, u?.member || null));
    }
  }

  text = text.replace(/<@!?(\d+)>/g, (_, id) => {
    if (selfUserId && id === selfUserId) {
      return selfHandle ? `@${selfHandle}` : "@you";
    }
    const handle = mentionMap.get(id);
    return handle ? `@${handle}` : "@user";
  });

  // Preserve custom emoji names cleanly as :name: so Gemini sees server emoji context.
  text = text.replace(/<a?:([A-Za-z0-9_]+):\d+>/g, ":$1:");
  text = text.replace(/\s+/g, " ").trim();
  return truncateText(text, maxChars);
}

export function stripEchoedSpeakerPrefix(text, { authorNames = [], selfNames = [] } = {}) {
  let out = String(text || "").trim();
  if (!out) return "";

  out = out.replace(/^\[id=[^\]\s]+\]\s*/i, "");

  const names = [...new Set([...authorNames, ...selfNames].filter(isRealName).map((n) => n.trim()))];
  names.sort((a, b) => b.length - a.length);
  for (const name of names) {
    const esc = escapeRegExp(name);
    out = out.replace(
      new RegExp(`^(?:-\\s*)?(?:@[ \\t]*)?${esc}(?:\\s*\\(replying to [^)]+\\))?\\s*:\\s*`, "iu"),
      ""
    );
  }
  return out.trim();
}

export function resolveOutgoingMentions(text, participants, { skipUserId = null } = {}) {
  if (!text) return "";
  let out = String(text);

  out = out.replace(/@(everyone|here)\b/gi, "@\u200b$1");
  out = out.replace(/<@&\d+>/g, "");

  if (!participants || participants.size === 0) return out.trim();

  const tier1 = new Map();
  const tier2 = new Map();
  const tier3 = new Map();
  const skipNames = new Set();
  let skipFallbackName = null;

  const addAlias = (map, name, id) => {
    const low = name.toLowerCase();
    if (low === "everyone" || low === "here" || name.length < 2) return;
    if (!map.has(low)) map.set(low, { name, id });
  };

  const orderedUsers = [...participants.values()].reverse();
  for (const user of orderedUsers) {
    if (!user?.id) continue;
    const primary = [user.handle, user.username].filter(isRealName).map((n) => n.trim());
    const secondary = [user.nick, user.globalName].filter(isRealName).map((n) => n.trim());

    if (skipUserId && user.id === skipUserId) {
      skipFallbackName = user.handle || user.username || user.nick || user.globalName || null;
      for (const n of [...primary, ...secondary]) {
        if (n.length < 2) continue;
        skipNames.add(n);
        if (/\s/.test(n)) {
          const compact = n.replace(/\s+/g, "");
          if (compact.length >= 3) skipNames.add(compact);
        }
      }
      continue;
    }

    for (const n of primary) addAlias(tier1, n, user.id);
    for (const n of secondary) {
      addAlias(tier2, n, user.id);
      if (/\s/.test(n)) {
        const compact = n.replace(/\s+/g, "");
        if (compact.length >= 3) addAlias(tier3, compact, user.id);
      }
    }
  }

  const mergedAliases = new Map();
  for (const tier of [tier1, tier2, tier3]) {
    for (const [low, entry] of tier.entries()) {
      if (!mergedAliases.has(low)) mergedAliases.set(low, entry);
    }
  }

  if (skipUserId) {
    out = out.replace(new RegExp(`^<@!?${escapeRegExp(skipUserId)}>\\s*[:,\\-]?\\s*`), "");
    if (skipFallbackName) {
      out = out.replace(new RegExp(`<@!?${escapeRegExp(skipUserId)}>`, "g"), skipFallbackName);
    }
    const sortedSkip = [...skipNames].sort((a, b) => b.length - a.length);
    for (const name of sortedSkip) {
      const esc = escapeRegExp(name);
      out = out.replace(new RegExp(`^@[ \\t]*${esc}(?![\\p{L}\\p{N}_])\\s*[:,\\-]?\\s*`, "iu"), "");
      out = out.replace(
        new RegExp(`(?<![\\p{L}\\p{N}_<])@[ \\t]*${esc}(?![\\p{L}\\p{N}_])`, "giu"),
        name
      );
    }
  }

  const aliasPairs = [...mergedAliases.values()].sort((a, b) => b.name.length - a.name.length);
  for (const { name, id } of aliasPairs) {
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}_<])@[ \\t]*${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`,
      "giu"
    );
    out = out.replace(re, `<@${id}>`);
  }

  return out.replace(/[ \t]{2,}/g, " ").trim();
}

export class ChannelContextStore {
  constructor({ maxMessages = 28, maxChars = 8000, ttlMs = 900000 } = {}) {
    this.maxMessages = maxMessages;
    this.maxChars = maxChars;
    this.ttlMs = ttlMs;
    this.channels = new Map();
    this.byId = new Map();
    this.participants = new Map();
  }

  _bucket(channelId) {
    let arr = this.channels.get(channelId);
    if (!arr) {
      arr = [];
      this.channels.set(channelId, arr);
    }
    return arr;
  }

  _idMap(channelId) {
    let map = this.byId.get(channelId);
    if (!map) {
      map = new Map();
      this.byId.set(channelId, map);
    }
    return map;
  }

  _userBucket(channelId) {
    let map = this.participants.get(channelId);
    if (!map) {
      map = new Map();
      this.participants.set(channelId, map);
    }
    return map;
  }

  getMessage(channelId, messageId) {
    return this.byId.get(channelId)?.get(messageId) || null;
  }

  getLatestMessage(channelId, { excludeId = null } = {}) {
    const arr = this.channels.get(channelId);
    if (!arr || arr.length === 0) return null;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (excludeId && arr[i].id === excludeId) continue;
      return arr[i];
    }
    return null;
  }

  getLatestOwnMessage(channelId) {
    const arr = this.channels.get(channelId);
    if (!arr || arr.length === 0) return null;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].role === "assistant" && arr[i].id) return arr[i];
    }
    return null;
  }

  rememberUser(channelId, userObj, memberObj = null, selfUserId = null) {
    const id = userObj?.id;
    if (!id || (selfUserId && id === selfUserId)) return;
    const map = this._userBucket(channelId);
    const prev = map.get(id) || { id };
    const nick = isRealName(memberObj?.nick) ? memberObj.nick.trim() : prev.nick || null;
    const globalName = isRealName(userObj?.global_name)
      ? userObj.global_name.trim()
      : prev.globalName || null;
    const username = isRealName(userObj?.username)
      ? userObj.username.trim()
      : prev.username || null;
    const handle =
      username ||
      (globalName ? globalName.replace(/\s+/g, "_") : null) ||
      (nick ? nick.replace(/\s+/g, "_") : null) ||
      id;
    map.delete(id);
    map.set(id, { id, username, globalName, nick, handle });
    while (map.size > MAX_PARTICIPANTS_PER_CHANNEL) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }

  rememberMessageUsers(channelId, msg, selfUserId = null) {
    if (!msg) return;
    if (msg.author) this.rememberUser(channelId, msg.author, msg.member, selfUserId);
    if (Array.isArray(msg.mentions)) {
      for (const u of msg.mentions) this.rememberUser(channelId, u, u?.member || null, selfUserId);
    }
    if (msg.referenced_message?.author) {
      this.rememberUser(
        channelId,
        msg.referenced_message.author,
        msg.referenced_message.member || null,
        selfUserId
      );
    }
  }

  getParticipants(channelId) {
    return this.participants.get(channelId) || new Map();
  }

  getUserAliases(channelId, userId) {
    const u = this.participants.get(channelId)?.get(userId);
    if (!u) return [];
    return [u.handle, u.username, u.nick, u.globalName].filter(isRealName);
  }

  purgeUser(channelId, userId) {
    if (!channelId || !userId) return;
    const uid = String(userId);
    const arr = this.channels.get(channelId);
    const idMap = this.byId.get(channelId);
    if (arr) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].authorId === uid) {
          const [removed] = arr.splice(i, 1);
          if (removed?.id) idMap?.delete(removed.id);
        }
      }
    }
    this.participants.get(channelId)?.delete(uid);
  }

  purgeUserAll(userId) {
    if (!userId) return;
    for (const channelId of this.channels.keys()) {
      this.purgeUser(channelId, userId);
    }
  }

  record(
    channelId,
    {
      id = null,
      role,
      authorId = null,
      author = null,
      text = "",
      replyToId = null,
      addressedToSelf = false,
      images = [],
      reactions = null,
      ts = null,
    }
  ) {
    if (!text && (!images || images.length === 0)) return;
    const stamp = Number.isFinite(ts) ? ts : Date.now();
    const arr = this._bucket(channelId);
    const idMap = this._idMap(channelId);

    if (id && idMap.has(id)) {
      const existing = idMap.get(id);
      if (text) existing.text = text;
      if (author) existing.author = author;
      if (authorId) existing.authorId = authorId;
      if (replyToId && !existing.replyToId) existing.replyToId = replyToId;
      if (addressedToSelf) existing.addressedToSelf = true;
      if (images?.length) existing.images = images;
      if (reactions && Object.keys(reactions).length > 0) {
        existing.reactions = { ...existing.reactions, ...reactions };
      }
      return;
    }

    const entry = {
      id: id || null,
      role,
      authorId: authorId || null,
      author: author || null,
      text: text || "",
      replyToId: replyToId || null,
      addressedToSelf: Boolean(addressedToSelf),
      images: Array.isArray(images) ? images : [],
      reactions: reactions && typeof reactions === "object" ? { ...reactions } : {},
      ts: stamp,
    };

    if (arr.length === 0 || arr[arr.length - 1].ts <= entry.ts) {
      arr.push(entry);
    } else {
      let ins = arr.length;
      while (ins > 0 && arr[ins - 1].ts > entry.ts) ins--;
      arr.splice(ins, 0, entry);
    }
    if (entry.id) idMap.set(entry.id, entry);

    while (arr.length > MAX_STORED_PER_CHANNEL) {
      const dropped = arr.shift();
      if (dropped?.id && idMap.get(dropped.id) === dropped) {
        idMap.delete(dropped.id);
      }
    }
  }

  recordDiscordMessage(
    channelId,
    msg,
    selfUserId,
    { maxMsgChars = 800, selfHandle = null, isIgnoredUser = null } = {}
  ) {
    if (!msg?.id) return null;
    if (isIgnoredUser && msg.author?.id && isIgnoredUser(msg.author.id)) return null;
    this.rememberMessageUsers(channelId, msg, selfUserId);

    // Record referenced_message if unseen (and not from an ignored user) so reply chains resolve cleanly.
    const ref = msg.referenced_message;
    const refIgnored = Boolean(isIgnoredUser && ref?.author?.id && isIgnoredUser(ref.author.id));
    if (ref?.id && !refIgnored && !this.byId.get(channelId)?.has(ref.id)) {
      const refIsSelf = Boolean(selfUserId && ref.author?.id === selfUserId);
      const refText = normalizeDiscordText(ref.content, ref, selfUserId, {
        participants: this.getParticipants(channelId),
        maxChars: maxMsgChars,
        selfHandle,
      });
      const refImgs = extractImageAttachments(ref);
      if (refText || refImgs.length > 0) {
        this.record(channelId, {
          id: ref.id,
          role: refIsSelf ? "assistant" : "user",
          authorId: ref.author?.id || null,
          author: refIsSelf ? selfHandle || "you" : resolveAuthorHandle(ref),
          text: refText,
          replyToId: ref.message_reference?.message_id || null,
          images: refImgs,
          ts: ref.timestamp ? Date.parse(ref.timestamp) : Date.now() - 1000,
        });
      }
    }

    const isSelf = Boolean(selfUserId && msg.author?.id === selfUserId);
    const text = normalizeDiscordText(msg.content, msg, selfUserId, {
      participants: this.getParticipants(channelId),
      maxChars: maxMsgChars,
      selfHandle,
    });
    const images = extractImageAttachments(msg);
    const replyToId = msg.message_reference?.message_id || null;
    const mentionedSelf = Boolean(
      selfUserId && Array.isArray(msg.mentions) && msg.mentions.some((u) => u?.id === selfUserId)
    );
    const repliedToSelf = Boolean(
      selfUserId &&
        (ref?.author?.id === selfUserId ||
          (replyToId && this.byId.get(channelId)?.get(replyToId)?.role === "assistant"))
    );

    const seededReactions = {};
    if (Array.isArray(msg.reactions)) {
      for (const r of msg.reactions) {
        if (!r?.emoji?.name) continue;
        const label = r.emoji.id ? `:${r.emoji.name}:` : r.emoji.name;
        const count = Number.isFinite(r.count) && r.count > 0 ? r.count : 1;
        seededReactions[label] = count;
      }
    }

    this.record(channelId, {
      id: msg.id,
      role: isSelf ? "assistant" : "user",
      authorId: msg.author?.id || null,
      author: isSelf ? selfHandle || "you" : resolveAuthorHandle(msg),
      text,
      replyToId,
      addressedToSelf: !isSelf && (mentionedSelf || repliedToSelf),
      images,
      reactions: seededReactions,
      ts: msg.timestamp ? Date.parse(msg.timestamp) : Date.now(),
    });
    return this.getMessage(channelId, msg.id);
  }

  delete(channelId, messageId) {
    const arr = this.channels.get(channelId);
    if (!arr || !messageId) return;
    const idx = arr.findIndex((m) => m.id === messageId);
    if (idx >= 0) arr.splice(idx, 1);
    this.byId.get(channelId)?.delete(messageId);
  }

  updateReaction(channelId, messageId, emoji, delta) {
    const entry = this.byId.get(channelId)?.get(messageId);
    if (!entry || !emoji?.name) return;
    const label = emoji.id ? `:${emoji.name}:` : emoji.name;
    const next = Math.max(0, (entry.reactions[label] || 0) + delta);
    if (next === 0) delete entry.reactions[label];
    else entry.reactions[label] = next;
  }

  _formatLine(m, idMap, selfHandle) {
    const speaker = m.role === "assistant" ? `${selfHandle || "you"} (you)` : `@${m.author || "user"}`;
    let replyTag = "";
    if (m.replyToId) {
      const parent = idMap.get(m.replyToId);
      if (parent) {
        const pName = parent.role === "assistant" ? "you" : `@${parent.author || "user"}`;
        replyTag = ` (replying to ${pName} #${m.replyToId})`;
      } else {
        replyTag = ` (replying to #${m.replyToId})`;
      }
    }
    const imgTag =
      m.images?.length > 0
        ? ` [${m.images.map((im) => `image:${im.filename}`).join(", ")}]`
        : "";
    const rxEntries = Object.entries(m.reactions || {});
    const rxTag =
      rxEntries.length > 0
        ? ` [reactions: ${rxEntries.map(([k, v]) => `${k}x${v}`).join(" ")}]`
        : "";
    const idTag = m.id ? `[id=${m.id}] ` : "";
    return `${idTag}${speaker}${replyTag}: ${m.text || "(image)"}${imgTag}${rxTag}`;
  }

  // Builds chronological multi-user + reply-chain transcript and collects batch image candidates.
  buildTurnSnapshot(channelId, batchMessageIds = [], { now = Date.now(), selfHandle = "you" } = {}) {
    const arr = this.channels.get(channelId) || [];
    const idMap = this._idMap(channelId);
    const batchSet = new Set(batchMessageIds.filter(Boolean));

    const selected = [];
    const selectedSet = new Set();
    let usedChars = 0;

    // 1. Always include messages in the active debounced batch first, plus their direct reply ancestors.
    const batchEntries = [];
    for (const id of batchMessageIds) {
      const entry = idMap.get(id);
      if (entry && !selectedSet.has(entry)) {
        batchEntries.push(entry);
        selectedSet.add(entry);
      }
    }

    const ancestors = [];
    for (const item of batchEntries) {
      let cur = item;
      let depth = 0;
      while (cur?.replyToId && depth < 6) {
        const parent = idMap.get(cur.replyToId);
        if (!parent || selectedSet.has(parent)) break;
        ancestors.push(parent);
        selectedSet.add(parent);
        cur = parent;
        depth++;
      }
    }

    for (const m of [...ancestors, ...batchEntries]) {
      usedChars += this._formatLine(m, idMap, selfHandle).length + 1;
      selected.push(m);
    }

    // 2. Fill remaining budget with recent channel messages within TTL.
    for (let i = arr.length - 1; i >= 0 && selected.length < this.maxMessages; i--) {
      const m = arr[i];
      if (selectedSet.has(m)) continue;
      if (m.ts && now - m.ts > this.ttlMs) continue;
      const lineLen = this._formatLine(m, idMap, selfHandle).length + 1;
      if (usedChars + lineLen > this.maxChars) break;
      selected.push(m);
      selectedSet.add(m);
      usedChars += lineLen;
    }

    // Restore chronological order.
    const order = new Map();
    for (let i = 0; i < arr.length; i++) order.set(arr[i], i);
    selected.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

    const historyLines = [];
    const newLines = [];
    const imageCandidates = [];
    const validTargetIds = [];

    for (const m of selected) {
      const line = this._formatLine(m, idMap, selfHandle);
      if (m.id && batchSet.has(m.id)) {
        newLines.push(line);
        validTargetIds.push(m.id);
        for (const img of m.images || []) {
          imageCandidates.push({ ...img, messageId: m.id });
        }
      } else {
        historyLines.push(line);
        if (m.id && m.role === "user") validTargetIds.push(m.id);
      }
    }

    // Also include image from a directly replied-to parent message if the new batch asked about it.
    for (const b of batchEntries) {
      if (!b.replyToId) continue;
      const parent = idMap.get(b.replyToId);
      if (parent?.images?.length) {
        for (const img of parent.images) {
          if (!imageCandidates.some((x) => x.url === img.url)) {
            imageCandidates.unshift({ ...img, messageId: parent.id });
          }
        }
      }
    }

    const defaultTargetId = batchEntries[batchEntries.length - 1]?.id || validTargetIds[validTargetIds.length - 1] || "";

    return {
      historyLines,
      newLines,
      batchEntries,
      imageCandidates,
      validTargetIds: [...new Set(validTargetIds)],
      defaultTargetId,
      totalChars: usedChars,
    };
  }
}
