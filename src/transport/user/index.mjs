import { EventEmitter } from "node:events";
import { UserDiscordApiClient } from "./api.mjs";
import { UserDiscordGatewayClient } from "./gateway.mjs";

export class UserDiscordTransport extends EventEmitter {
  constructor(cfg) {
    super();
    this.mode = "user";
    this.api = new UserDiscordApiClient(cfg.token, {
      baseUrl: cfg.discordApiBase,
    });
    this.gateway = new UserDiscordGatewayClient(cfg.token, {
      url: cfg.discordGatewayUrl,
    });

    this.gateway.on("ready", (ev) => this.emit("ready", ev));
    this.gateway.on("disconnected", (ev) => this.emit("disconnected", ev));
    this.gateway.on("warn", (msg) => this.emit("warn", msg));
    this.gateway.on("dispatch", ({ type, data }) => {
      if (!data) return;
      if (type === "MESSAGE_CREATE") this.emit("messageCreate", data);
      else if (type === "MESSAGE_UPDATE") this.emit("messageUpdate", data);
      else if (type === "MESSAGE_DELETE") this.emit("messageDelete", data);
      else if (type === "MESSAGE_REACTION_ADD") this.emit("reactionAdd", data);
      else if (type === "MESSAGE_REACTION_REMOVE") this.emit("reactionRemove", data);
      else if (type === "GUILD_EMOJIS_UPDATE") this.emit("guildEmojisUpdate", data);
    });
  }

  connect() {
    this.gateway.connect();
  }

  shutdown() {
    this.gateway.shutdown();
  }

  subscribeChannel(guildId, channelId) {
    this.gateway.subscribeChannel(guildId, channelId);
  }

  fetchCurrentUser() {
    return this.api.fetchCurrentUser();
  }

  fetchChannel(channelId) {
    return this.api.fetchChannel(channelId);
  }

  fetchGuildEmojis(guildId) {
    return this.api.fetchGuildEmojis(guildId);
  }

  fetchMessages(channelId, limit = 25) {
    return this.api.fetchMessages(channelId, limit);
  }

  triggerTyping(channelId) {
    return this.api.triggerTyping(channelId);
  }

  addReaction(channelId, messageId, emoji) {
    return this.api.addReaction(channelId, messageId, emoji);
  }

  removeOwnReaction(channelId, messageId, emoji) {
    return this.api.removeOwnReaction(channelId, messageId, emoji);
  }

  deleteMessage(channelId, messageId) {
    return this.api.deleteMessage(channelId, messageId);
  }

  sendMessage(channelId, content, opts = {}) {
    return this.api.sendMessage(channelId, content, opts);
  }
}
