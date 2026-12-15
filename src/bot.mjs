import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, maskSecret } from "./config.mjs";
import { createTransport, HttpError } from "./transport/index.mjs";
import {
  ChannelContextStore,
  resolveOutgoingMentions,
  stripEchoedSpeakerPrefix,
} from "./context.mjs";
import { EmojiValidator } from "./emoji.mjs";
import { IgnoreStore } from "./ignore.mjs";
import { OwnerCommandHandler } from "./owner.mjs";
import { fetchInlineImages } from "./vision.mjs";
import { ChannelDebouncer } from "./debounce.mjs";
import { buildTurnContents, parseStructuredAction } from "./gemini/schema.mjs";
import { GeminiRouter, isHeavyTurn } from "./gemini/router.mjs";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function makeLogger(levelName = "info") {
  const min = LEVELS[levelName] ?? LEVELS.info;
  const emit = (lvl, msg, meta = null) => {
    if ((LEVELS[lvl] ?? 20) < min) return;
    const ts = new Date().toISOString();
    const extra = meta ? ` ${JSON.stringify(meta)}` : "";
    console.log(`[${ts}] [${lvl.toUpperCase()}] ${msg}${extra}`);
  };
  return {
    debug: (m, x) => emit("debug", m, x),
    info: (m, x) => emit("info", m, x),
    warn: (m, x) => emit("warn", m, x),
    error: (m, x) => emit("error", m, x),
  };
}

export class DiscordGeminiGateway {
  constructor(cfg) {
    this.cfg = cfg;
    this.log = makeLogger(cfg.logLevel);
    this.transport = createTransport(cfg);
    this.router = new GeminiRouter(cfg);
    this.context = new ChannelContextStore(cfg.context);
    this.emoji = new EmojiValidator({ reactCooldownMs: cfg.emoji.reactCooldownMs });
    this.ignoreStore = new IgnoreStore({
      filePath: cfg.rootDir ? path.join(cfg.rootDir, ".run", "ignored.json") : null,
    });
    this.ownerCommands = new OwnerCommandHandler(this);
    this.debouncer = new ChannelDebouncer({
      ms: cfg.debounce.ms,
      directMs: cfg.debounce.directMs,
      maxMs: cfg.debounce.maxMs,
      onFlush: (batch) => this._enqueueBatch(batch),
    });

    this.selfUser = null;
    this.selfUserId = cfg.tokenUserId || null;
    this.selfHandle = null;
    this.selfAliases = [];

    this.channelMeta = new Map(); // channelId -> { guildId, name }
    this.queues = new Map(); // channelId -> array of jobs
    this.busy = new Set(); // channelId currently executing
    this.lastChannelActionAt = new Map();
    this.lastAmbientEvalAt = new Map();
    this.lastUserReplyAt = new Map();
    this.quotaFile = cfg.rootDir ? path.join(cfg.rootDir, ".run", "quota.json") : null;
    this.bootstrapped = false;
    this.stopping = false;

    this._bindTransport();
  }

  _isIgnoredUser(userId) {
    if (!userId) return false;
    const uid = String(userId);
    if (this.selfUserId && uid === this.selfUserId) return false;
    if (this.cfg.ownerUserSet?.has(uid)) return false;
    return this.ignoreStore.has(uid);
  }

  _bindTransport() {
    this.transport.on("ready", ({ type, data }) => {
      if (data?.user) this._setSelfUser(data.user);
      this.log.info("Discord gateway ready", {
        type,
        user: this.selfHandle || this.selfUserId,
        channels: this.cfg.channels.length,
        owners: this.cfg.ownerUserIds?.length || 0,
        ignored: this.ignoreStore.size(),
      });
      if (type === "READY" || !this.bootstrapped) {
        this._bootstrapChannels().catch((err) => {
          this.log.warn("Channel bootstrap warning", { err: err.message });
        });
      }
    });

    this.transport.on("disconnected", ({ reason, fatal }) => {
      this.log.warn("Discord gateway disconnected", { reason, fatal });
      if (fatal) {
        this.log.error("Fatal Discord gateway error; shutting down");
        this.shutdown();
        process.exitCode = 1;
      }
    });

    this.transport.on("warn", (msg) => this.log.warn("Transport warning", { msg }));
    this.transport.on("messageCreate", (msg) => this._onMessageCreate(msg));
    this.transport.on("messageUpdate", (msg) => this._onMessageUpdate(msg));
    this.transport.on("messageDelete", (ev) => {
      if (ev?.channel_id && ev?.id) this.context.delete(ev.channel_id, ev.id);
    });
    this.transport.on("reactionAdd", (ev) => {
      if (ev?.channel_id && ev?.message_id && ev?.emoji) {
        const guildId = ev.guild_id || this.channelMeta.get(ev.channel_id)?.guildId || null;
        if (guildId) this.emoji.noteReaction(guildId, ev.emoji);
        this.context.updateReaction(ev.channel_id, ev.message_id, ev.emoji, 1);
      }
    });
    this.transport.on("reactionRemove", (ev) => {
      if (ev?.channel_id && ev?.message_id && ev?.emoji) {
        this.context.updateReaction(ev.channel_id, ev.message_id, ev.emoji, -1);
      }
    });
    this.transport.on("guildEmojisUpdate", (ev) => {
      if (ev?.guild_id && Array.isArray(ev.emojis)) {
        this.emoji.loadGuild(ev.guild_id, ev.emojis);
      }
    });
  }

  _setSelfUser(user) {
    if (!user?.id) return;
    this.selfUser = user;
    this.selfUserId = user.id;
    this.selfHandle = user.username || user.global_name || user.id;
    this.selfAliases = [user.username, user.global_name, this.selfHandle].filter(Boolean);
  }

  async start() {
    if (!this.cfg.token) throw new Error("DISCORD_TOKEN is missing");
    if (this.cfg.channels.length === 0) throw new Error("DISCORD_CHANNELS is empty");
    if (this.cfg.gemini.apiKeys.length === 0) throw new Error("No Gemini API key configured");

    this.log.info("Starting discord-gemini-gateway", {
      transport: this.cfg.transportMode,
      token: maskSecret(this.cfg.token),
      channels: this.cfg.channels.length,
      owners: this.cfg.ownerUserIds?.length || 0,
      ownerPrefix: this.cfg.ownerPrefix || null,
      ignored: this.ignoreStore.size(),
      triggerMode: this.cfg.triggerMode,
      keys: this.cfg.gemini.apiKeys.map((k) => k.name),
      fastModels: this.cfg.gemini.models.fast,
      heavyModels: this.cfg.gemini.models.heavy,
      vision: this.cfg.vision.enabled,
      dryRun: this.cfg.dryRun,
    });

    try {
      const me = await this.transport.fetchCurrentUser();
      this._setSelfUser(me);
    } catch (err) {
      this.log.warn("Pre-connect /users/@me check failed (continuing to gateway)", { err: err.message });
    }

    this.transport.connect();
  }

  _writeQuotaState({ exhausted = false, lastError = null, lastModel = null, lastKey = null } = {}) {
    try {
      if (!this.quotaFile || !this.router?.getCooldownSummary) return;
      const dir = path.dirname(this.quotaFile);
      fs.mkdirSync(dir, { recursive: true });
      const now = Date.now();
      const cooldowns = this.router.getCooldownSummary().map((c) => ({
        ...c,
        until: now + c.remaining_sec * 1000,
      }));
      const payload = { updatedAt: new Date(now).toISOString(), exhausted, lastError, lastModel, lastKey, cooldowns };
      fs.writeFileSync(this.quotaFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } catch {}
  }

  _recordSentChunks(channelId, sent, fallbackText, replyToId) {
    const arr = Array.isArray(sent) ? sent : sent ? [sent] : [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!item?.id) continue;
      this.context.record(channelId, {
        id: item.id,
        role: "assistant",
        authorId: this.selfUserId,
        author: this.selfHandle || "you",
        text: item.content || (i === 0 ? fallbackText : ""),
        replyToId: i === 0 ? replyToId : null,
      });
    }
  }

  _pruneRateMaps(now) {
    if (this.lastUserReplyAt.size <= 128) return;
    const cutoff = now - Math.max(this.cfg.rate.userCooldownMs * 4, 60_000);
    for (const [k, ts] of this.lastUserReplyAt.entries()) {
      if (ts < cutoff) this.lastUserReplyAt.delete(k);
    }
  }

  shutdown() {
    if (this.stopping) return;
    this.stopping = true;
    this.debouncer.cancelAll();
    this.transport.shutdown();
    this.log.info("Gateway stopped");
  }

  async _bootstrapChannels() {
    this.bootstrapped = true;
    for (const channelId of this.cfg.channels) {
      try {
        const ch = await this.transport.fetchChannel(channelId);
        const guildId = ch?.guild_id || null;
        const name = ch?.name || channelId;
        this.channelMeta.set(channelId, { guildId, name });
        if (guildId) {
          this.transport.subscribeChannel(guildId, channelId);
          if (this.cfg.emoji.enabled && !this.emoji.hasGuild(guildId)) {
            try {
              const emojis = await this.transport.fetchGuildEmojis(guildId);
              this.emoji.loadGuild(guildId, emojis);
            } catch (e) {
              this.log.debug("Guild emoji fetch skipped", { guildId, err: e.message });
            }
          }
        }
        if (this.cfg.context.seedLimit > 0) {
          const history = await this.transport.fetchMessages(channelId, this.cfg.context.seedLimit);
          if (Array.isArray(history)) {
            const ordered = [...history].reverse();
            for (const m of ordered) {
              if (this._isIgnoredUser(m.author?.id)) continue;
              if (guildId) {
                this.emoji.noteMessage(guildId, m.content);
                for (const r of m.reactions || []) {
                  if (r?.emoji) this.emoji.noteReaction(guildId, r.emoji);
                }
              }
              this.context.recordDiscordMessage(channelId, m, this.selfUserId, {
                maxMsgChars: this.cfg.context.maxMsgChars,
                selfHandle: this.selfHandle,
                isIgnoredUser: (uid) => this._isIgnoredUser(uid),
              });
            }
          }
        }
        this.log.info("Channel ready", { channelId, name, guildId: guildId || "dm" });
      } catch (err) {
        this.log.warn("Failed to bootstrap channel", { channelId, err: err.message });
      }
    }
  }

  _isDirectTrigger(msg, entry) {
    if (entry?.addressedToSelf) return true;
    const raw = String(msg?.content || "").trim();
    if (this.cfg.prefix && raw.toLowerCase().startsWith(this.cfg.prefix.toLowerCase())) {
      return true;
    }
    return false;
  }

  _onMessageUpdate(msg) {
    if (!msg?.channel_id || !this.cfg.channelSet.has(msg.channel_id)) return;
    if (!msg.content && !msg.attachments?.length) return;
    if (this._isIgnoredUser(msg.author?.id)) return;
    this.context.recordDiscordMessage(msg.channel_id, msg, this.selfUserId, {
      maxMsgChars: this.cfg.context.maxMsgChars,
      selfHandle: this.selfHandle,
      isIgnoredUser: (uid) => this._isIgnoredUser(uid),
    });
  }

  _onMessageCreate(msg) {
    if (this.stopping || !msg?.channel_id || !msg?.id) return;
    const channelId = msg.channel_id;
    if (!this.cfg.channelSet.has(channelId)) return;

    const guildId = msg.guild_id || this.channelMeta.get(channelId)?.guildId || null;
    if (guildId && !this.channelMeta.has(channelId)) {
      this.channelMeta.set(channelId, { guildId, name: channelId });
    }

    // 1. Deterministic Owner Action differentiator (strictly outside AI brain and chat context).
    if (!(this.selfUserId && msg.author?.id === this.selfUserId)) {
      const ownerCmd = this.ownerCommands.match(msg);
      if (ownerCmd) {
        this.ownerCommands.execute(msg, ownerCmd).catch((err) => {
          this.log.warn("Owner command execution error", { channelId, err: err.message });
        });
        return;
      }
    }

    // 2. Skip ignored users completely (neither recorded into AI context nor allowed to trigger).
    if (this._isIgnoredUser(msg.author?.id)) return;

    if (guildId) this.emoji.noteMessage(guildId, msg.content);

    const entry = this.context.recordDiscordMessage(channelId, msg, this.selfUserId, {
      maxMsgChars: this.cfg.context.maxMsgChars,
      selfHandle: this.selfHandle,
      isIgnoredUser: (uid) => this._isIgnoredUser(uid),
    });
    if (!entry) return;

    if (this.selfUserId && msg.author?.id === this.selfUserId) return;
    if (!this.cfg.allowBots && msg.author?.bot) return;

    const direct = this._isDirectTrigger(msg, entry);
    const mode = this.cfg.triggerMode;
    if (mode === "prefix") {
      const raw = String(msg.content || "").trim();
      if (!this.cfg.prefix || !raw.toLowerCase().startsWith(this.cfg.prefix.toLowerCase())) return;
    } else if (mode === "mention_or_reply" && !direct) {
      return;
    }

    // Cheap ambient gate before debouncing/calling Gemini.
    if (!direct) {
      const now = Date.now();
      const lastAmbient = this.lastAmbientEvalAt.get(channelId) || 0;
      if (now - lastAmbient < this.cfg.rate.ambientCooldownMs) {
        this.log.debug("Ambient message skipped by local cooldown", { channelId, id: msg.id });
        return;
      }
    }

    this.debouncer.push(channelId, msg.id, {
      direct,
      authorId: msg.author?.id || null,
    });
  }

  _enqueueBatch(batch) {
    const { channelId } = batch;
    let q = this.queues.get(channelId);
    if (!q) {
      q = [];
      this.queues.set(channelId, q);
    }
    if (q.length >= this.cfg.rate.maxQueueDepth) {
      const tail = q[q.length - 1];
      tail.messageIds = [...new Set([...tail.messageIds, ...batch.messageIds])];
      tail.hasDirect = tail.hasDirect || batch.hasDirect;
      tail.lastAt = batch.lastAt;
    } else {
      q.push({ ...batch, enqueuedAt: Date.now() });
    }
    this._drainChannel(channelId);
  }

  async _drainChannel(channelId) {
    if (this.busy.has(channelId) || this.stopping) return;
    const q = this.queues.get(channelId);
    if (!q || q.length === 0) return;

    this.busy.add(channelId);
    try {
      while (q.length > 0 && !this.stopping) {
        const job = q.shift();
        const ageMs = Date.now() - job.enqueuedAt;
        if (ageMs > this.cfg.rate.maxJobAgeMs) {
          this.log.debug("Dropped stale job", { channelId, ageMs });
          continue;
        }
        await this._processBatch(job);
      }
    } finally {
      this.busy.delete(channelId);
    }
  }

  async _processBatch(job) {
    const { channelId, messageIds, hasDirect } = job;
    const now = Date.now();
    this._pruneRateMaps(now);

    if (!hasDirect) {
      const lastAmbient = this.lastAmbientEvalAt.get(channelId) || 0;
      if (now - lastAmbient < this.cfg.rate.ambientCooldownMs) return;
      this.lastAmbientEvalAt.set(channelId, now);
    }

    const lastCh = this.lastChannelActionAt.get(channelId) || 0;
    if (!hasDirect && now - lastCh < this.cfg.rate.channelCooldownMs) return;

    const snapshot = this.context.buildTurnSnapshot(channelId, messageIds, {
      now,
      selfHandle: this.selfHandle || "you",
    });
    if (snapshot.newLines.length === 0) return;

    const meta = this.channelMeta.get(channelId) || { guildId: null, name: "" };
    const inlineImages = this.cfg.vision.enabled
      ? await fetchInlineImages(snapshot.imageCandidates, this.cfg.vision)
      : [];

    const emojiContextText = [
      ...snapshot.historyLines.slice(-6),
      ...snapshot.newLines,
    ].join(" ");
    const shortlist =
      this.cfg.emoji.enabled && meta.guildId
        ? this.emoji.shortlist(meta.guildId, this.cfg.emoji.shortlistMax, emojiContextText)
        : [];

    const contents = buildTurnContents({
      snapshot,
      channelName: meta.name,
      selfHandle: this.selfHandle || "you",
      triggerKind: hasDirect ? "direct" : "ambient",
      emojiShortlist: shortlist,
      reactionsEnabled: this.cfg.emoji.reactionsEnabled,
      inlineImages,
    });

    if (hasDirect && this.cfg.typing && !this.cfg.dryRun) {
      this.transport.triggerTyping(channelId).catch(() => {});
    }

    const heavy = isHeavyTurn(snapshot, inlineImages);
    let result;
    try {
      result = await this.router.generateAction({ contents, heavy });
      this._writeQuotaState({ exhausted: false, lastError: null, lastModel: result.model, lastKey: result.keyName });
    } catch (err) {
      const exhausted = /All Gemini routes exhausted|invalid_key|daily_quota/i.test(err.message || "");
      this._writeQuotaState({ exhausted, lastError: err.message });
      this.log.warn(
        exhausted ? "GEMINI_QUOTA_EXHAUSTED (add/switch key: bot key add <name> --use)" : "Gemini generation failed",
        { channelId, heavy, err: err.message }
      );
      return;
    }

    const action = parseStructuredAction(result.text, {
      validTargetIds: snapshot.validTargetIds,
      defaultTargetId: snapshot.defaultTargetId,
    });
    if (!action) {
      this.log.warn("Unparseable structured action from Gemini", {
        channelId,
        model: result.model,
        raw: result.text.slice(0, 180),
      });
      return;
    }

    this.log.info("Turn decided", {
      channelId,
      model: result.model,
      key: result.keyName,
      ms: result.latencyMs,
      trigger: hasDirect ? "direct" : "ambient",
      heavy,
      images: inlineImages.length,
      decision: action.decision,
      emoji: action.emoji || undefined,
      target: action.target_message_id,
    });

    if (action.decision === "silent") return;

    const targetEntry = this.context.getMessage(channelId, action.target_message_id);
    if (targetEntry?.authorId && !hasDirect) {
      const lastU = this.lastUserReplyAt.get(`${channelId}:${targetEntry.authorId}`) || 0;
      if (Date.now() - lastU < this.cfg.rate.userCooldownMs) {
        this.log.debug("User cooldown suppressed ambient action", { channelId, user: targetEntry.authorId });
        return;
      }
    }

    // 1. Reaction action
    if (
      this.cfg.emoji.reactionsEnabled &&
      (action.decision === "react" || action.decision === "reply_and_react") &&
      action.emoji &&
      action.target_message_id
    ) {
      const reactKey = this.emoji.validateReaction(action.emoji, meta.guildId, channelId);
      if (reactKey) {
        if (this.cfg.dryRun) {
          this.log.info("[DRY_RUN] addReaction", { channelId, target: action.target_message_id, reactKey });
        } else {
          try {
            await this.transport.addReaction(channelId, action.target_message_id, reactKey);
            this.lastChannelActionAt.set(channelId, Date.now());
          } catch (err) {
            this.log.warn("addReaction failed", { channelId, reactKey, err: err.message });
          }
        }
      } else {
        this.log.debug("Reaction rejected by EmojiValidator/cooldown", { rawEmoji: action.emoji });
      }
    }

    // 2. Reply action
    if ((action.decision === "reply" || action.decision === "reply_and_react") && action.reply_text) {
      let text = stripEchoedSpeakerPrefix(action.reply_text, {
        authorNames: targetEntry?.authorId
          ? this.context.getUserAliases(channelId, targetEntry.authorId)
          : [],
        selfNames: this.selfAliases,
      });

      if (this.cfg.emoji.enabled) {
        text = this.emoji.validateReplyText(text, meta.guildId);
      }

      const useReplyRef = Boolean(this.cfg.replyReference && action.target_message_id);
      if (this.cfg.allowMentions) {
        text = resolveOutgoingMentions(text, this.context.getParticipants(channelId), {
          skipUserId: useReplyRef ? targetEntry?.authorId || null : null,
        });
      }

      if (!text) return;

      if (this.cfg.dryRun) {
        this.log.info("[DRY_RUN] sendMessage", {
          channelId,
          replyTo: useReplyRef ? action.target_message_id : null,
          text,
        });
        return;
      }

      try {
        const sent = await this.transport.sendMessage(channelId, text, {
          replyToMessageId: useReplyRef ? action.target_message_id : null,
          replyToGuildId: meta.guildId,
        });
        this.lastChannelActionAt.set(channelId, Date.now());
        if (targetEntry?.authorId) {
          this.lastUserReplyAt.set(`${channelId}:${targetEntry.authorId}`, Date.now());
        }
        this._recordSentChunks(channelId, sent, text, useReplyRef ? action.target_message_id : null);
      } catch (err) {
        if (err instanceof HttpError && err.isUnknownMessage && useReplyRef) {
          const fallbackSent = await this.transport.sendMessage(channelId, text, { replyToMessageId: null });
          this.lastChannelActionAt.set(channelId, Date.now());
          this._recordSentChunks(channelId, fallbackSent, text, null);
        } else {
          this.log.warn("sendMessage failed", { channelId, err: err.message });
        }
      }
    }
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig();
  const gw = new DiscordGeminiGateway(cfg);
  process.on("SIGINT", () => {
    gw.shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    gw.shutdown();
    process.exit(0);
  });
  gw.start().catch((err) => {
    console.error("FATAL:", err.message);
    process.exit(1);
  });
}
