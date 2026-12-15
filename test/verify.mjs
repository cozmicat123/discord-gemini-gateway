import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { EventEmitter } from "node:events";

import { loadConfig, getUserIdFromToken, maskSecret } from "../src/config.mjs";
import { EmojiValidator } from "../src/emoji.mjs";
import { IgnoreStore } from "../src/ignore.mjs";
import { parseOwnerCommand } from "../src/owner.mjs";
import { extractImageAttachments, fetchInlineImages } from "../src/vision.mjs";
import {
  ChannelContextStore,
  normalizeDiscordText,
  resolveOutgoingMentions,
  stripEchoedSpeakerPrefix,
} from "../src/context.mjs";
import { ChannelDebouncer } from "../src/debounce.mjs";
import {
  ACTION_JSON_SCHEMA,
  buildTurnContents,
  parseStructuredAction,
} from "../src/gemini/schema.mjs";
import {
  GeminiRouter,
  buildGenerateContentPayload,
  classifyGeminiError,
  isHeavyTurn,
  msUntilNextPacificMidnight,
} from "../src/gemini/router.mjs";
import { GatewayZlibStream } from "../src/transport/user/zlib_stream.mjs";
import { UserDiscordApiClient, HttpError } from "../src/transport/user/api.mjs";
import { UserDiscordGatewayClient } from "../src/transport/user/gateway.mjs";
import { getGatewayIdentifyProperties, getSuperPropertiesObject } from "../src/transport/user/super_properties.mjs";
import { splitMessage } from "../src/transport/index.mjs";
import { DiscordGeminiGateway } from "../src/bot.mjs";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeRedPng() {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeGatewayCfg(overrides = {}) {
  return {
    rootDir: null,
    transportMode: "user",
    token: "fake",
    tokenUserId: "999000000000000000",
    channels: ["111111111111111111"],
    channelSet: new Set(["111111111111111111"]),
    ownerUserIds: ["777000000000000000"],
    ownerUserSet: new Set(["777000000000000000"]),
    ownerPrefix: ".",
    triggerMode: "all",
    prefix: "!ai",
    allowBots: false,
    replyReference: true,
    typing: true,
    allowMentions: true,
    debounce: { ms: 30, directMs: 20, maxMs: 80 },
    rate: {
      channelCooldownMs: 0,
      userCooldownMs: 0,
      ambientCooldownMs: 0,
      minSendGapMs: 0,
      maxSendsPerMin: 0,
      maxSendsPerHour: 0,
      limitedPauseMs: 60000,
      autoModPauseMs: 60000,
      autoModBurstLimit: 3,
      maxQueueDepth: 4,
      maxJobAgeMs: 10000,
    },
    context: { maxMessages: 20, maxChars: 4000, maxMsgChars: 400, ttlMs: 600000, seedLimit: 0 },
    vision: { enabled: false, maxImages: 0, maxBytes: 1024, timeoutMs: 2000 },
    emoji: { enabled: true, reactionsEnabled: true, shortlistMax: 48, reactCooldownMs: 0 },
    gemini: {
      apiBase: "https://invalid",
      apiKeys: [{ name: "test", key: "k" }],
      personaPrompt: "persona",
      models: { fast: ["gemini-3.5-flash-lite:MINIMAL"], heavy: ["gemini-3.6-flash:LOW"] },
      fastMaxTokens: 256,
      heavyMaxTokens: 512,
      timeoutMs: 5000,
      deadlineMs: 10000,
    },
    dryRun: false,
    logLevel: "error",
    ...overrides,
  };
}

await test("config loads .env, owner IDs, multi-key keys.env priority, verbatim prompt.txt, rejects Bot prefix", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dgw-test-"));
  try {
    const uidB64 = Buffer.from("123456789012345678", "utf8").toString("base64");
    const fakeTok = `${uidB64}.XXXXXX.YYYYYYYYYYYY`;
    fs.writeFileSync(
      path.join(tmp, ".env"),
      `DISCORD_TOKEN=${fakeTok}\nDISCORD_CHANNELS=111111111111111111,222222222222222222\nOWNER_USER_IDS=777000000000000000\nOWNER_PREFIX=.\nDISCORD_TRIGGER_MODE=all\n`
    );
    fs.writeFileSync(
      path.join(tmp, "keys.env"),
      `ACTIVE_KEY=backup\nKEY_default=AIzaKeyOne11111\nKEY_backup=AIzaKeyTwo22222\n`
    );
    fs.writeFileSync(path.join(tmp, "prompt.txt"), "Pure persona line 1.\nPure persona line 2.\n");

    const cfg = loadConfig({ rootDir: tmp, envFile: path.join(tmp, ".env") });
    assert.equal(cfg.tokenUserId, "123456789012345678");
    assert.equal(getUserIdFromToken(fakeTok), "123456789012345678");
    assert.equal(maskSecret("abcdefghijklmno"), "abcd...lmno");
    assert.deepEqual(cfg.channels, ["111111111111111111", "222222222222222222"]);
    assert.deepEqual(cfg.ownerUserIds, ["777000000000000000"]);
    assert.equal(cfg.ownerPrefix, ".");
    assert.equal(cfg.emoji.shortlistMax, 48);
    assert.deepEqual(
      cfg.gemini.apiKeys.map((k) => k.name),
      ["backup", "default"]
    );
    assert.equal(cfg.gemini.personaPrompt, "Pure persona line 1.\nPure persona line 2.");

    assert.throws(
      () => loadConfig({ rootDir: tmp, envFile: path.join(tmp, ".env"), overrides: { DISCORD_TOKEN: "Bot abc.def.ghi" } }),
      /Bot /
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("EmojiValidator ranks context-matching emojis first, validates Unicode flags/keycaps via Intl.Segmenter, enforces cooldown", () => {
  const ev = new EmojiValidator({ reactCooldownMs: 10000 });
  ev.loadGuild("g1", [
    { id: "101", name: "kekw", available: true, animated: false, roles: [] },
    { id: "102", name: "anim", available: true, animated: true, roles: [] },
    { id: "103", name: "locked", available: true, animated: false, roles: ["r1"] },
    { id: "104", name: "sadge", available: true, animated: false, roles: [] },
    { id: "105", name: "pepe_clown", available: true, animated: false, roles: [] },
  ]);
  ev.noteMessage("g1", "lol <:sadge:104> <:sadge:104>");
  ev.noteReaction("g1", { id: "101", name: "kekw" });
  assert.deepEqual(ev.shortlist("g1", 3), ["sadge", "kekw", "pepe_clown"]);
  // Context keyword match promotes pepe_clown above usage-only emojis
  assert.equal(ev.shortlist("g1", 3, "absolute clown take bro")[0], "pepe_clown");

  assert.equal(
    ev.validateReplyText("nice :KEKW: and :fake_emoji: <:anim:102>!", "g1"),
    "nice <:kekw:101> and!"
  );
  assert.equal(ev.validateReaction(":kekw:", "g1", "c1", { now: 1000 }), "kekw:101");
  // Within cooldown -> suppressed
  assert.equal(ev.validateReaction("\u{1F525}", "g1", "c1", { now: 5000 }), null);
  // After cooldown -> allowed (Unicode fire, flag, keycap)
  assert.equal(ev.validateReaction("\u{1F525}", "g1", "c1", { now: 12000 }), "\u{1F525}");
  assert.equal(ev.validateReaction("\u{1F1EE}\u{1F1F3}", "g1", "c1", { now: 25000 }), "\u{1F1EE}\u{1F1F3}");
  assert.equal(ev.validateReaction("1\uFE0F\u20E3", "g1", "c1", { now: 40000 }), "1\uFE0F\u20E3");
  // Multi-emoji or plain text or fake custom rejected
  assert.equal(ev.validateReaction("\u{1F525}\u{1F480}", "g1", "c1", { now: 60000 }), null);
  assert.equal(ev.validateReaction("lol", "g1", "c1", { now: 75000 }), null);
  assert.equal(ev.validateReaction(":does_not_exist:", "g1", "c1", { now: 90000 }), null);
});

await test("vision extracts PNG/JPEG/WebP attachments/embeds and fetches inlineData with magic sniff & cap", async () => {
  const pngBuf = makeRedPng();
  const msg = {
    attachments: [
      { url: "https://cdn.example/a.png", content_type: "image/png", filename: "a.png", size: pngBuf.length },
      { url: "https://cdn.example/doc.pdf", content_type: "application/pdf", filename: "doc.pdf", size: 100 },
    ],
    embeds: [{ image: { url: "https://cdn.example/b.webp" } }],
  };
  const found = extractImageAttachments(msg);
  assert.equal(found.length, 2);
  assert.equal(found[0].mimeType, "image/png");
  assert.equal(found[1].mimeType, "image/webp");

  const fakeFetch = async () => ({
    ok: true,
    headers: new Headers({ "content-type": "application/octet-stream", "content-length": String(pngBuf.length) }),
    arrayBuffer: async () => pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength),
  });
  const parts = await fetchInlineImages([found[0]], { maxImages: 2, maxBytes: 1024 * 1024, fetchImpl: fakeFetch });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].inlineData.mimeType, "image/png");
  assert.equal(Buffer.from(parts[0].inlineData.data, "base64").equals(pngBuf), true);
});

await test("ChannelContextStore tracks reply chains, seeded reactions, images, purgeUser, and outgoing mentions", () => {
  const store = new ChannelContextStore({ maxMessages: 20, maxChars: 4000, ttlMs: 600000 });
  const selfId = "999";
  store.recordDiscordMessage(
    "ch1",
    {
      id: "m1",
      author: { id: "u1", username: "alice" },
      content: "check this <:kekw:101>",
      attachments: [{ url: "https://cdn.example/pic.png", content_type: "image/png", filename: "pic.png" }],
      reactions: [{ emoji: { name: "\u{1F525}" }, count: 2 }],
      timestamp: "2026-12-12T10:00:00Z",
    },
    selfId,
    { selfHandle: "botuser" }
  );
  store.recordDiscordMessage(
    "ch1",
    {
      id: "m2",
      author: { id: "u2", username: "bob" },
      content: "<@999> what do you think of @alice pic?",
      mentions: [{ id: "999", username: "botuser" }],
      message_reference: { message_id: "m1" },
      timestamp: "2026-12-12T10:00:05Z",
    },
    selfId,
    { selfHandle: "botuser" }
  );

  const snap = store.buildTurnSnapshot("ch1", ["m2"], { now: Date.parse("2026-12-12T10:00:06Z"), selfHandle: "botuser" });
  assert.equal(snap.historyLines.length, 1);
  assert.match(snap.historyLines[0], /\[id=m1\] @alice: check this :kekw:/);
  assert.match(snap.historyLines[0], /\[reactions: \u{1F525}x2\]/u);
  assert.equal(snap.newLines.length, 1);
  assert.match(snap.newLines[0], /\[id=m2\] @bob \(replying to @alice #m1\): @botuser what do you think/);
  assert.equal(snap.imageCandidates.length, 1);
  assert.equal(snap.imageCandidates[0].messageId, "m1");

  store.purgeUserAll("u1");
  assert.equal(store.getMessage("ch1", "m1"), null);

  const resolved = resolveOutgoingMentions("hey @bob and @everyone", store.getParticipants("ch1"), {
    skipUserId: "u99",
  });
  assert.equal(resolved, "hey <@u2> and @\u200beveryone");
  assert.equal(stripEchoedSpeakerPrefix("[id=m2] @botuser: real reply", { selfNames: ["botuser"] }), "real reply");
  assert.equal(normalizeDiscordText("<@999> hi", {}, "999", { selfHandle: "me" }), "@me hi");
});

await test("ChannelDebouncer merges bursts and respects directMs & maxMs", async () => {
  const flushed = [];
  const deb = new ChannelDebouncer({
    ms: 120,
    directMs: 40,
    maxMs: 150,
    onFlush: (b) => flushed.push(b),
  });
  deb.push("c1", "m1", { direct: false, authorId: "u1" });
  deb.push("c1", "m2", { direct: true, authorId: "u1" });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0].messageIds, ["m1", "m2"]);
  assert.equal(flushed[0].hasDirect, true);
  deb.cancelAll();
});

await test("schema builds pure-persona payload without temperature and parses structured actions robustly", () => {
  const payload = buildGenerateContentPayload({
    personaPrompt: "Just my persona.",
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    maxOutputTokens: 256,
    thinkingLevel: "MINIMAL",
  });
  assert.equal(payload.systemInstruction.parts[0].text, "Just my persona.");
  assert.equal("temperature" in payload.generationConfig, false);
  assert.deepEqual(payload.generationConfig.responseJsonSchema, ACTION_JSON_SCHEMA);

  const ticks = String.fromCharCode(96).repeat(3);
  const fenced = `${ticks}json\n{"decision":"reply_and_react","target_message_id":"m2","reply_text":"lol true","emoji":"\u{1F525}"}\n${ticks}`;
  const a1 = parseStructuredAction(fenced, { validTargetIds: ["m1", "m2"], defaultTargetId: "m2" });
  assert.deepEqual(a1, {
    decision: "reply_and_react",
    target_message_id: "m2",
    reply_text: "lol true",
    emoji: "\u{1F525}",
  });

  const a2 = parseStructuredAction(
    JSON.stringify({ decision: "reply", target_message_id: "9999", reply_text: "   ", emoji: "" }),
    { validTargetIds: ["m1"], defaultTargetId: "m1" }
  );
  assert.equal(a2.decision, "silent");
  assert.equal(a2.target_message_id, "m1");
});

await test("GeminiRouter sends API key in x-goog-api-key header, falls back on MAX_TOKENS truncation & daily 429", async () => {
  const dailyErr = classifyGeminiError(429, "Quota exceeded for GenerateRequestsPerDayPerProjectPerModel", null);
  assert.equal(dailyErr.kind, "daily_quota");
  assert.ok(dailyErr.cooldownMs >= 300_000 && dailyErr.cooldownMs <= 86_700_000);
  assert.ok(msUntilNextPacificMidnight() >= 300_000);

  const calls = [];
  const mockFetch = async (url, init) => {
    const hdrKey = init?.headers?.["x-goog-api-key"] || "";
    assert.equal(url.includes("?key="), false, "API key must not be in query string");
    calls.push({ url, hdrKey });
    if (url.includes("gemini-3.6-flash") && hdrKey === "KEY1") {
      return {
        ok: false,
        status: 429,
        headers: new Headers(),
        text: async () => "GenerateRequestsPerDay exceeded",
      };
    }
    if (url.includes("gemini-3.6-flash") && hdrKey === "KEY2") {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"decision":"reply","reply_text":"cut off' }] } }],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      decision: "reply",
                      target_message_id: "m1",
                      reply_text: "routed ok",
                      emoji: "",
                    }),
                  },
                ],
              },
            },
          ],
        }),
    };
  };

  const router = new GeminiRouter(
    {
      gemini: {
        apiBase: "https://example.invalid/v1beta",
        apiKeys: [
          { name: "k1", key: "KEY1" },
          { name: "k2", key: "KEY2" },
        ],
        personaPrompt: "persona",
        models: {
          fast: ["gemini-3.5-flash-lite:MINIMAL"],
          heavy: ["gemini-3.6-flash:LOW"],
        },
        fastMaxTokens: 256,
        heavyMaxTokens: 1024,
        timeoutMs: 5000,
        deadlineMs: 10000,
      },
    },
    { fetchImpl: mockFetch }
  );

  const res = await router.generateAction({
    contents: [{ role: "user", parts: [{ text: "analyze stack trace" }] }],
    heavy: true,
  });
  assert.equal(res.model, "gemini-3.5-flash-lite");
  assert.equal(calls.length, 3);
  const cd = router.getCooldownSummary();
  assert.ok(cd.some((c) => c.bucket === "km:k1:gemini-3.6-flash" && c.kind === "daily_quota"));

  assert.equal(isHeavyTurn({ batchEntries: [{ text: "short hi" }] }, []), false);
  assert.equal(isHeavyTurn({ batchEntries: [{ text: "explain why this traceback happens in node" }] }, []), true);
});

await test("GatewayZlibStream inflates split zlib-stream frames and isolates handler errors", async () => {
  const got = [];
  const handlerErrs = [];
  const streamErrs = [];
  const z = new GatewayZlibStream(
    (msg) => {
      got.push(msg);
      if (got.length === 1) throw new Error("boom in handler");
    },
    (err) => streamErrs.push(err),
    (err) => handlerErrs.push(err)
  );

  const def = zlib.createDeflate();
  const compressFrame = (str) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      const onData = (c) => chunks.push(c);
      def.on("data", onData);
      def.once("error", reject);
      def.write(Buffer.from(str, "utf8"));
      def.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        def.off("data", onData);
        resolve(Buffer.concat(chunks));
      });
    });

  const f1 = await compressFrame('{"op":10,"d":{"heartbeat_interval":45000}}');
  const f2 = await compressFrame('{"op":11}');
  z.feed(f1.subarray(0, 7));
  z.feed(f1.subarray(7));
  z.feed(f2);
  await new Promise((r) => setTimeout(r, 40));
  z.end();
  def.close();

  assert.equal(streamErrs.length, 0);
  assert.equal(handlerErrs.length, 1);
  assert.deepEqual(got, ['{"op":10,"d":{"heartbeat_interval":45000}}', '{"op":11}']);
  assert.equal(splitMessage("a".repeat(2500), 2000).length, 2);
});

await test("UserDiscordApiClient sends empty body for PUT reaction & DELETE message", async () => {
  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, method: init.method, body: init.body, ct: init.headers["Content-Type"] });
    return { ok: true, status: 204, headers: new Headers(), text: async () => "" };
  };
  try {
    const api = new UserDiscordApiClient("tok");
    await api.addReaction("c1", "m1", "kekw:101");
    await api.deleteMessage("c1", "m1");
    assert.equal(seen.length, 2);
    assert.equal(seen[0].body, undefined);
    assert.equal(seen[0].ct, undefined);
    assert.equal(seen[1].method, "DELETE");
    assert.equal(seen[1].body, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test("IgnoreStore persists across reloads and OwnerCommandHandler executes deterministic actions without calling Gemini", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dgw-owner-"));
  try {
    const ignoreFile = path.join(tmp, ".run", "ignored.json");
    const store1 = new IgnoreStore({ filePath: ignoreFile });
    assert.equal(store1.add("555000000000000000", "troll"), true);
    const store2 = new IgnoreStore({ filePath: ignoreFile });
    assert.equal(store2.has("555000000000000000"), true);
    assert.equal(store2.remove("555000000000000000"), true);

    assert.deepEqual(parseOwnerCommand(".say hello world", "."), { cmd: "say", args: "hello world" });
    assert.equal(parseOwnerCommand(".unknown foo", "."), null);

    const actions = [];
    const fakeTransport = new EventEmitter();
    fakeTransport.connect = () => {};
    fakeTransport.shutdown = () => {};
    fakeTransport.subscribeChannel = () => {};
    fakeTransport.fetchCurrentUser = async () => ({ id: "999000000000000000", username: "botself" });
    fakeTransport.fetchChannel = async () => ({ id: "111111111111111111", guild_id: "g1", name: "general" });
    fakeTransport.fetchGuildEmojis = async () => [{ id: "555", name: "kekw", available: true, animated: false, roles: [] }];
    fakeTransport.fetchMessages = async () => [];
    fakeTransport.triggerTyping = async () => {};
    fakeTransport.addReaction = async (ch, mid, emoji) => actions.push({ op: "react", ch, mid, emoji });
    fakeTransport.removeOwnReaction = async (ch, mid, emoji) => actions.push({ op: "unreact", ch, mid, emoji });
    fakeTransport.deleteMessage = async (ch, mid) => actions.push({ op: "del", ch, mid });
    fakeTransport.sendMessage = async (ch, content, opts) => {
      actions.push({ op: "send", ch, content, opts });
      return [{ id: `sent_${actions.length}`, content }];
    };

    let aiCalls = 0;
    const gw = new DiscordGeminiGateway(makeFakeGatewayCfg({ rootDir: tmp }));
    gw.transport = fakeTransport;
    gw._bindTransport();
    gw.router = {
      generateAction: async () => {
        aiCalls++;
        return {
          text: JSON.stringify({ decision: "reply", target_message_id: "m1", reply_text: "hi", emoji: "" }),
          model: "gemini-3.5-flash-lite",
          keyName: "test",
          latencyMs: 5,
        };
      },
    };
    gw._setSelfUser({ id: "999000000000000000", username: "botself" });
    await gw._bootstrapChannels();

    // Regular user speaks -> enters context
    fakeTransport.emit("messageCreate", {
      id: "m_troll_1",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "555000000000000000", username: "troll" },
      content: "annoying spam",
    });
    assert.ok(gw.context.getMessage("111111111111111111", "m_troll_1"));

    // Non-owner tries .say -> NOT treated as owner command
    assert.equal(gw.ownerCommands.match({ author: { id: "555000000000000000" }, content: ".say hacked" }), null);

    // Owner runs .ignore @troll -> purges context + acks with checkmark, zero AI calls
    fakeTransport.emit("messageCreate", {
      id: "m_own_1",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "777000000000000000", username: "owner" },
      content: ".ignore <@555000000000000000>",
      mentions: [{ id: "555000000000000000", username: "troll" }],
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gw.ignoreStore.has("555000000000000000"), true);
    assert.equal(gw.context.getMessage("111111111111111111", "m_troll_1"), null);

    // Ignored user pings bot -> completely skipped from context and triggers
    fakeTransport.emit("messageCreate", {
      id: "m_troll_2",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "555000000000000000", username: "troll" },
      content: "<@999000000000000000> answer me",
      mentions: [{ id: "999000000000000000", username: "botself" }],
    });

    // Owner runs .say, .react, .unreact, .del
    fakeTransport.emit("messageCreate", {
      id: "m_own_2",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "777000000000000000", username: "owner" },
      content: ".say yo :kekw:",
    });
    await new Promise((r) => setTimeout(r, 20));
    fakeTransport.emit("messageCreate", {
      id: "m_own_3",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "777000000000000000", username: "owner" },
      content: ".del",
    });
    await new Promise((r) => setTimeout(r, 60));
    gw.shutdown();

    assert.equal(gw.context.getMessage("111111111111111111", "m_troll_2"), null);
    assert.ok(actions.some((a) => a.op === "send" && a.content === "yo <:kekw:555>"));
    assert.ok(actions.some((a) => a.op === "del"));
    assert.equal(aiCalls, 0); // .ignore purged m_troll_1 before debounce flush; zero AI calls
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test("DiscordGeminiGateway offline E2E: debounce -> reply_and_react + silent turn + RESUMED skips re-bootstrap", async () => {
  const sentMessages = [];
  const addedReactions = [];
  let bootstrapFetches = 0;
  const fakeTransport = new EventEmitter();
  fakeTransport.connect = () => {};
  fakeTransport.shutdown = () => {};
  fakeTransport.subscribeChannel = () => {};
  fakeTransport.fetchCurrentUser = async () => ({ id: "999000000000000000", username: "botself" });
  fakeTransport.fetchChannel = async () => {
    bootstrapFetches++;
    return { id: "111111111111111111", guild_id: "g1", name: "general" };
  };
  fakeTransport.fetchGuildEmojis = async () => [{ id: "555", name: "kekw", available: true, animated: false, roles: [] }];
  fakeTransport.fetchMessages = async () => [];
  fakeTransport.triggerTyping = async () => {};
  fakeTransport.addReaction = async (ch, mid, emoji) => addedReactions.push({ ch, mid, emoji });
  fakeTransport.sendMessage = async (ch, content, opts) => {
    sentMessages.push({ ch, content, opts });
    return [{ id: `sent_${sentMessages.length}`, content }];
  };

  let turnIdx = 0;
  const gw = new DiscordGeminiGateway(makeFakeGatewayCfg());
  gw.transport = fakeTransport;
  gw._bindTransport();
  gw.router = {
    generateAction: async () => {
      turnIdx++;
      if (turnIdx === 1) {
        return {
          text: JSON.stringify({
            decision: "reply_and_react",
            target_message_id: "m10",
            reply_text: "yeah :kekw: :fake:",
            emoji: ":kekw:",
          }),
          model: "gemini-3.5-flash-lite",
          keyName: "test",
          latencyMs: 12,
        };
      }
      return {
        text: JSON.stringify({ decision: "silent", target_message_id: "m11", reply_text: "", emoji: "" }),
        model: "gemini-3.5-flash-lite",
        keyName: "test",
        latencyMs: 8,
      };
    },
  };

  fakeTransport.emit("ready", { type: "READY", data: { user: { id: "999000000000000000", username: "botself" } } });
  await new Promise((r) => setTimeout(r, 20));
  fakeTransport.emit("ready", { type: "RESUMED", data: {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bootstrapFetches, 1, "RESUMED should not re-bootstrap channels");

  fakeTransport.emit("messageCreate", {
    id: "m10",
    channel_id: "111111111111111111",
    guild_id: "g1",
    author: { id: "u1", username: "alice" },
    content: "<@999000000000000000> yo that was wild",
    mentions: [{ id: "999000000000000000", username: "botself" }],
  });
  await new Promise((r) => setTimeout(r, 80));

  fakeTransport.emit("messageCreate", {
    id: "m11",
    channel_id: "111111111111111111",
    guild_id: "g1",
    author: { id: "u2", username: "bob" },
    content: "brb dinner",
  });
  await new Promise((r) => setTimeout(r, 80));
  gw.shutdown();

  assert.equal(turnIdx, 2);
  assert.equal(addedReactions.length, 1);
  assert.deepEqual(addedReactions[0], { ch: "111111111111111111", mid: "m10", emoji: "kekw:555" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].content, "yeah <:kekw:555>");
  assert.equal(sentMessages[0].opts.replyToMessageId, "m10");
});

await test("Phase 2+3 schema includes context-aware emoji, sparse reaction & ambient silence guidance", () => {
  const contents = buildTurnContents({
    snapshot: { historyLines: [], newLines: ["[id=m1] alice: hey"], validTargetIds: ["m1"], defaultTargetId: "m1" },
    channelName: "general",
    selfHandle: "bot",
    triggerKind: "ambient",
    emojiShortlist: ["kekw", "sadge"],
    reactionsEnabled: true,
  });
  const text = contents[0].parts[0].text;
  assert.ok(text.includes("match by name meaning"));
  assert.ok(text.includes("Reactions are optional and sparse"));
  assert.ok(text.includes("Ambient turn: choose"));
});

await test("User transport matches protocol: unified SuperProperties, nonce on sendMessage, no default allowed_mentions, no intents on user OP_IDENTIFY", async () => {
  const sp = getSuperPropertiesObject();
  const idProps = getGatewayIdentifyProperties();
  assert.equal(idProps.device, sp.device);
  assert.equal(typeof sp.os_sdk_version, "string");
  assert.equal(typeof idProps.os_sdk_version, "string");
  assert.equal(idProps.client_build_number, sp.client_build_number);
  assert.notEqual(sp.launch_signature, "00000000-0000-0000-0000-000000000000");

  const sentFrames = [];
  const gwClient = new UserDiscordGatewayClient("tok");
  gwClient._startHeartbeat = () => {};
  gwClient._send = (op, d) => sentFrames.push({ op, d });
  gwClient._onHello({ heartbeat_interval: 45000 });
  assert.equal(sentFrames.length, 1);
  assert.equal(sentFrames[0].op, 2);
  assert.equal("intents" in sentFrames[0].d, false, "user OP_IDENTIFY should omit intents");
  assert.equal(sentFrames[0].d.properties.device, sp.device);

  const origFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ id: "m1", content: "hi" }) };
  };
  try {
    const api = new UserDiscordApiClient("tok");
    await api.sendMessage("c1", "hello");
    await api.sendMessage("c1", "silent ping", { allowedMentions: { parse: [], replied_user: false } });
    assert.match(bodies[0].nonce, /^\d{15,22}$/);
    assert.equal(bodies[0].flags, 0);
    assert.equal("allowed_mentions" in bodies[0], false);
    assert.deepEqual(bodies[1].allowed_mentions, { parse: [], replied_user: false });
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test("Safeguards: 401 fail-fast, 403/340013 write pause, 200000 AutoMod burst pause, direct-trigger send cap, owner no-ack on 340013", async () => {
  // 1. Pre-connect 401 aborts before gateway connect
  {
    let connected = false;
    const gw = new DiscordGeminiGateway(makeFakeGatewayCfg());
    gw.transport = new EventEmitter();
    gw.transport.connect = () => { connected = true; };
    gw.transport.shutdown = () => {};
    gw.transport.fetchCurrentUser = async () => {
      throw new HttpError(401, JSON.stringify({ message: "401: Unauthorized", code: 0 }));
    };
    await assert.rejects(() => gw.start(), /HTTP 401/);
    assert.equal(connected, false);
  }

  // 2. 403/340013 pauses outbound writes + skips Gemini; owner command skips ❌ ack on 340013
  {
    let aiCalls = 0;
    let reactCalls = 0;
    let sendCalls = 0;
    const fakeTransport = new EventEmitter();
    fakeTransport.connect = () => {};
    fakeTransport.shutdown = () => {};
    fakeTransport.subscribeChannel = () => {};
    fakeTransport.fetchChannel = async () => ({ id: "111111111111111111", guild_id: "g1", name: "general" });
    fakeTransport.fetchGuildEmojis = async () => [];
    fakeTransport.fetchMessages = async () => [];
    fakeTransport.triggerTyping = async () => {};
    fakeTransport.addReaction = async () => { reactCalls++; };
    fakeTransport.sendMessage = async () => {
      sendCalls++;
      throw new HttpError(403, JSON.stringify({ message: "Access limited", code: 340013 }));
    };

    const gw = new DiscordGeminiGateway(makeFakeGatewayCfg());
    gw.transport = fakeTransport;
    gw._bindTransport();
    gw._setSelfUser({ id: "999000000000000000", username: "botself" });
    gw.router = {
      generateAction: async () => {
        aiCalls++;
        return {
          text: JSON.stringify({ decision: "reply", target_message_id: "m1", reply_text: "hi", emoji: "" }),
          model: "gemini-3.5-flash-lite",
          keyName: "test",
          latencyMs: 5,
        };
      },
    };
    await gw._bootstrapChannels();

    // First direct message hits 340013 and triggers global write pause
    fakeTransport.emit("messageCreate", {
      id: "m1",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "u1", username: "alice" },
      content: "<@999000000000000000> ping 1",
      mentions: [{ id: "999000000000000000", username: "botself" }],
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(aiCalls, 1);
    assert.equal(sendCalls, 1);
    assert.equal(gw._isWritePaused("111111111111111111").paused, true);

    // Second direct message is skipped before Gemini while paused
    fakeTransport.emit("messageCreate", {
      id: "m2",
      channel_id: "111111111111111111",
      guild_id: "g1",
      author: { id: "u1", username: "alice" },
      content: "<@999000000000000000> ping 2",
      mentions: [{ id: "999000000000000000", username: "botself" }],
    });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(aiCalls, 1);

    // Owner .say failing with 340013 does NOT fire ❌ reaction ack
    await gw.ownerCommands.execute(
      { id: "m_own", channel_id: "111111111111111111", guild_id: "g1", author: { id: "777000000000000000" }, content: ".say hi" },
      { cmd: "say", args: "hi" }
    );
    assert.equal(reactCalls, 0);
    gw.shutdown();
  }

  // 3. AutoMod 200000 burst pauses channel + direct-trigger rolling send cap
  {
    const gw = new DiscordGeminiGateway(
      makeFakeGatewayCfg({
        rate: {
          channelCooldownMs: 0,
          userCooldownMs: 0,
          ambientCooldownMs: 0,
          minSendGapMs: 0,
          maxSendsPerMin: 2,
          maxSendsPerHour: 10,
          limitedPauseMs: 60000,
          autoModPauseMs: 120000,
          autoModBurstLimit: 2,
          maxQueueDepth: 4,
          maxJobAgeMs: 10000,
        },
      })
    );
    const amErr = new HttpError(400, JSON.stringify({ message: "Blocked", code: 200000 }));
    gw._handleDiscordWriteError("c1", amErr, "sendMessage");
    assert.equal(gw._isWritePaused("c1").paused, true);
    gw._handleDiscordWriteError("c1", amErr, "sendMessage");
    assert.ok(gw._isWritePaused("c1").remainingMs > 60000);

    gw._noteOutboundSend(Date.now());
    gw._noteOutboundSend(Date.now());
    const budget = gw._checkSendBudget(Date.now());
    assert.equal(budget.ok, false);
    assert.equal(budget.reason, "max_sends_per_min");
    gw.shutdown();
  }
});

console.log(`ALL_OFFLINE_TESTS_PASSED (${passed})`);
