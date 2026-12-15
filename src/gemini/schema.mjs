// Single-turn structured JSON action schema for Gemini v1beta responseJsonSchema.
export const ACTION_JSON_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    decision: {
      type: "string",
      enum: ["reply", "react", "reply_and_react", "silent"],
    },
    target_message_id: {
      type: "string",
    },
    reply_text: {
      type: "string",
    },
    emoji: {
      type: "string",
    },
  },
  required: ["decision", "target_message_id", "reply_text", "emoji"],
  additionalProperties: false,
});

const VALID_DECISIONS = new Set(["reply", "react", "reply_and_react", "silent"]);

export function buildTurnContents({
  snapshot,
  channelName = "",
  selfHandle = "you",
  triggerKind = "ambient",
  emojiShortlist = [],
  reactionsEnabled = true,
  inlineImages = [],
}) {
  const headerLines = [
    `Channel: ${channelName ? `#${channelName}` : "discord"} | Your handle: @${selfHandle} | Trigger: ${triggerKind}`,
  ];
  if (emojiShortlist.length > 0) {
    headerLines.push(
      `Server custom emojis (match by name meaning; usable inline in reply_text or as reaction): ${emojiShortlist.map((e) => `:${e}:`).join(" ")}`
    );
  }

  const sections = [headerLines.join("\n")];
  if (snapshot.historyLines.length > 0) {
    sections.push(`Recent context:\n${snapshot.historyLines.join("\n")}`);
  }
  sections.push(`New messages:\n${snapshot.newLines.join("\n")}`);

  const allowedDecisions = reactionsEnabled
    ? "reply, react, reply_and_react, or silent"
    : "reply or silent";
  const footerLines = [
    `Valid target_message_id values: ${snapshot.validTargetIds.join(", ") || snapshot.defaultTargetId}`,
    `Respond with JSON matching the schema: decision (${allowedDecisions}), target_message_id, reply_text (empty string if not replying), emoji (single Unicode emoji or :server_emoji_name:, empty string if not reacting).`,
  ];
  if (emojiShortlist.length > 0) {
    footerLines.push(
      "Emoji context: when a server :emoji_name: or Unicode emoji naturally matches the tone or topic of the message, you may include it inline in reply_text or as a reaction—match the meaning of its name and avoid repeating the same emoji."
    );
  }
  if (reactionsEnabled) {
    footerLines.push(
      'Reactions are optional and sparse: use decision "reply" with emoji "" for ordinary replies; only use "react" or "reply_and_react" when an emoji genuinely fits the message (never pick a random server emoji).'
    );
  }
  if (triggerKind === "ambient") {
    footerLines.push('Ambient turn: choose "silent" unless jumping in genuinely fits the conversation.');
  }
  const footer = footerLines.join("\n");
  sections.push(footer);

  const parts = [{ text: sections.join("\n\n") }];
  for (const img of inlineImages) {
    if (!img?.inlineData?.data || !img?.inlineData?.mimeType) continue;
    parts.push({
      text: `Attached image${img.messageId ? ` from [id=${img.messageId}]` : ""}: ${img.label || "image"}`,
    });
    parts.push({ inlineData: img.inlineData });
  }

  return [{ role: "user", parts }];
}

export function parseStructuredAction(rawText, { validTargetIds = [], defaultTargetId = "" } = {}) {
  let clean = String(rawText || "").trim();
  if (!clean) return null;

  // Strip accidental markdown fences if a model ever wraps JSON.
  const fenceRe = new RegExp("^\\x60{3}(?:json)?\\s*([\\s\\S]*?)\\s*\\x60{3}$", "i");
  const m = clean.match(fenceRe);
  if (m) clean = m[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch {
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(clean.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  let decision = String(parsed.decision || "").trim().toLowerCase();
  if (!VALID_DECISIONS.has(decision)) return null;

  const validSet = new Set(validTargetIds.map(String));
  let targetId = String(parsed.target_message_id || "").trim().replace(/^#/, "");
  if (!targetId || (validSet.size > 0 && !validSet.has(targetId))) {
    targetId = String(defaultTargetId || "");
  }

  const replyText = typeof parsed.reply_text === "string" ? parsed.reply_text.trim() : "";
  const emoji = typeof parsed.emoji === "string" ? parsed.emoji.trim() : "";

  if (decision === "reply" && !replyText) decision = "silent";
  if (decision === "react" && !emoji) decision = "silent";
  if (decision === "reply_and_react") {
    if (!replyText && !emoji) decision = "silent";
    else if (!replyText) decision = "react";
    else if (!emoji) decision = "reply";
  }

  return {
    decision,
    target_message_id: targetId,
    reply_text: decision === "reply" || decision === "reply_and_react" ? replyText : "",
    emoji: decision === "react" || decision === "reply_and_react" ? emoji : "",
  };
}
