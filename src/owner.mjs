import { SNOWFLAKE_RE } from "./config.mjs";
import { HttpError } from "./transport/index.mjs";

// Deterministic, zero-AI owner command differentiator (strictly gated to OWNER_USER_IDS).
const MENTION_OR_ID_RE = /^(?:<@!?(\d{15,22})>|(\d{15,22}))$/;
const SUPPORTED_CMDS = new Set([
  "say",
  "reply",
  "del",
  "unreply",
  "react",
  "unreact",
  "ignore",
  "unignore",
  "ignored",
]);

export function parseOwnerCommand(rawContent, prefix = ".") {
  if (!prefix) return null;
  const text = String(rawContent || "").trim();
  if (!text || !text.startsWith(prefix)) return null;
  const body = text.slice(prefix.length);
  const m = body.match(/^([a-zA-Z]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const cmd = m[1].toLowerCase();
  if (!SUPPORTED_CMDS.has(cmd)) return null;
  return { cmd, args: (m[2] || "").trim() };
}

function extractFirstToken(str) {
  const m = String(str || "").trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!m) return { first: "", rest: "" };
  return { first: m[1], rest: (m[2] || "").trim() };
}

export class OwnerCommandHandler {
  constructor(gw) {
    this.gw = gw;
  }

  isOwner(userId) {
    return Boolean(userId && this.gw.cfg.ownerUserSet?.has(String(userId)));
  }

  match(msg) {
    if (!msg?.author?.id || !this.isOwner(msg.author.id)) return null;
    return parseOwnerCommand(msg.content, this.gw.cfg.ownerPrefix);
  }

  async _ack(channelId, messageId, ok) {
    if (!channelId || !messageId) return;
    const emoji = ok ? "\u2705" : "\u274c";
    if (this.gw.cfg.dryRun) {
      this.gw.log.info("[DRY_RUN] owner ack", { channelId, messageId, emoji });
      return;
    }
    try {
      await this.gw.transport.addReaction(channelId, messageId, emoji);
    } catch {}
  }

  async _sendAndRecord(channelId, guildId, rawText, replyToMessageId = null) {
    let text = rawText;
    if (this.gw.cfg.emoji.enabled) text = this.gw.emoji.validateReplyText(text, guildId);
    if (!text) return false;
    if (this.gw.cfg.dryRun) {
      this.gw.log.info("[DRY_RUN] owner send", { channelId, replyToMessageId, text });
      return true;
    }
    const sent = await this.gw.transport.sendMessage(channelId, text, {
      replyToMessageId,
      replyToGuildId: replyToMessageId ? guildId : null,
    });
    this.gw._recordSentChunks(channelId, sent, text, replyToMessageId);
    return true;
  }

  _resolveTargetMessageId(channelId, msg, args, { ownOnly = false } = {}) {
    const repliedId = msg?.message_reference?.message_id || null;
    if (repliedId) return { messageId: repliedId, rest: args };

    const { first, rest } = extractFirstToken(args);
    if (SNOWFLAKE_RE.test(first)) return { messageId: first, rest };

    const latest = ownOnly
      ? this.gw.context.getLatestOwnMessage(channelId)
      : this.gw.context.getLatestMessage(channelId, { excludeId: msg?.id });
    return { messageId: latest?.id || null, rest: args };
  }

  _resolveTargetUser(channelId, msg, args) {
    const { first } = extractFirstToken(args);
    const m = first.match(MENTION_OR_ID_RE);
    if (m) {
      const id = m[1] || m[2];
      const mentioned = (msg?.mentions || []).find((u) => u?.id === id);
      const participant = this.gw.context.getParticipants(channelId)?.get(id);
      const label = mentioned?.username || participant?.handle || null;
      return { id, label };
    }

    const refAuthor = msg?.referenced_message?.author;
    if (refAuthor?.id) {
      return { id: refAuthor.id, label: refAuthor.username || refAuthor.global_name || null };
    }

    const refId = msg?.message_reference?.message_id;
    if (refId) {
      const entry = this.gw.context.getMessage(channelId, refId);
      if (entry?.authorId) return { id: entry.authorId, label: entry.author || null };
    }
    return null;
  }

  async execute(msg, parsed) {
    const channelId = msg.channel_id;
    const guildId = msg.guild_id || this.gw.channelMeta.get(channelId)?.guildId || null;
    const { cmd, args } = parsed;

    this.gw.log.info("Owner command", { channelId, cmd, ownerId: msg.author.id });

    try {
      if (cmd === "say") {
        const ok = await this._sendAndRecord(channelId, guildId, args, null);
        if (!ok) return this._ack(channelId, msg.id, false);
        return;
      }

      if (cmd === "reply") {
        let targetId = msg?.message_reference?.message_id || null;
        let text = args;
        if (!targetId) {
          const tok = extractFirstToken(args);
          if (SNOWFLAKE_RE.test(tok.first)) {
            targetId = tok.first;
            text = tok.rest;
          }
        }
        if (!targetId) return this._ack(channelId, msg.id, false);
        const ok = await this._sendAndRecord(channelId, guildId, text, targetId);
        if (!ok) return this._ack(channelId, msg.id, false);
        return;
      }

      if (cmd === "del" || cmd === "unreply") {
        const { messageId } = this._resolveTargetMessageId(channelId, msg, args, { ownOnly: true });
        if (!messageId) return this._ack(channelId, msg.id, false);
        if (this.gw.cfg.dryRun) {
          this.gw.log.info("[DRY_RUN] owner deleteMessage", { channelId, messageId });
          return;
        }
        await this.gw.transport.deleteMessage(channelId, messageId);
        this.gw.context.delete(channelId, messageId);
        return;
      }

      if (cmd === "react" || cmd === "unreact") {
        const { messageId, rest } = this._resolveTargetMessageId(channelId, msg, args, { ownOnly: false });
        const rawEmoji = extractFirstToken(rest).first;
        const reactKey = this.gw.emoji.validateReaction(rawEmoji, guildId, channelId, {
          ignoreCooldown: true,
        });
        if (!messageId || !reactKey) return this._ack(channelId, msg.id, false);
        if (this.gw.cfg.dryRun) {
          this.gw.log.info(`[DRY_RUN] owner ${cmd}`, { channelId, messageId, reactKey });
          return;
        }
        if (cmd === "react") {
          await this.gw.transport.addReaction(channelId, messageId, reactKey);
        } else {
          await this.gw.transport.removeOwnReaction(channelId, messageId, reactKey);
        }
        return;
      }

      if (cmd === "ignore") {
        const target = this._resolveTargetUser(channelId, msg, args);
        if (!target?.id || target.id === this.gw.selfUserId || this.isOwner(target.id)) {
          return this._ack(channelId, msg.id, false);
        }
        this.gw.ignoreStore.add(target.id, target.label);
        this.gw.context.purgeUserAll(target.id);
        return this._ack(channelId, msg.id, true);
      }

      if (cmd === "unignore") {
        const target = this._resolveTargetUser(channelId, msg, args);
        if (!target?.id) return this._ack(channelId, msg.id, false);
        const removed = this.gw.ignoreStore.remove(target.id);
        return this._ack(channelId, msg.id, removed);
      }

      if (cmd === "ignored") {
        const list = this.gw.ignoreStore.list();
        const summary =
          list.length === 0
            ? "Ignored users: none"
            : `Ignored (${list.length}): ${list.map((u) => (u.label ? `${u.label} (${u.id})` : u.id)).join(", ")}`;
        if (this.gw.cfg.dryRun) {
          this.gw.log.info("[DRY_RUN] owner ignored", { summary });
          return;
        }
        await this.gw.transport.sendMessage(channelId, summary, {
          replyToMessageId: msg.id,
          replyToGuildId: guildId,
          allowedMentions: { parse: [], replied_user: false },
        });
        return;
      }
    } catch (err) {
      if (this.gw._handleDiscordWriteError) {
        this.gw._handleDiscordWriteError(channelId, err, `owner.${cmd}`);
      } else {
        this.gw.log.warn("Owner command failed", { channelId, cmd, err: err.message });
      }
      const skipAck =
        err instanceof HttpError &&
        (err.isUnauthorized ||
          err.isAccountLimited ||
          err.isVerificationRequired ||
          err.isMissingPermissions ||
          err.isCaptchaRequired ||
          err.isAutoModBlock);
      if (!skipAck) {
        await this._ack(channelId, msg.id, false);
      }
    }
  }
}
