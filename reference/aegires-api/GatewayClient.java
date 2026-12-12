package a.b.api;

import android.os.Handler;

import a.b.util.SuperProperties;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

import okio.ByteString;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.DataFormatException;

public class GatewayClient extends WebSocketListener {
    private static final String TAG = "GatewayClient";
    private static final String DEFAULT_URL =
            "wss://gateway.discord.gg/?v=10&encoding=json&compress=zlib-stream";
    private static final int CAPABILITIES = 1734653;
    private static final int OP_DISPATCH = 0;
    private static final int OP_HEARTBEAT = 1;
    private static final int OP_IDENTIFY = 2;
    private static final int OP_PRESENCE_UPDATE = 3;
    private static final int OP_RESUME = 6;
    private static final int OP_RECONNECT = 7;
    private static final int OP_INVALID_SESSION = 9;
    private static final int OP_HELLO = 10;
    private static final int OP_HEARTBEAT_ACK = 11;
    private static final int OP_GUILD_SUBSCRIBE = 14;
    private static final long DEFAULT_HEARTBEAT_INTERVAL_MS = 45000L;
    private static final long MAX_BACKOFF_MS = 30000L;

    public interface Listener {
        void onReady(JSONObject readyPayload);

        void onDispatch(String eventType, JSONObject data);

        void onDisconnected(String reason);
    }

    public static final int INTENT_GUILDS = 1 << 0;
    public static final int INTENT_GUILD_MESSAGES = 1 << 9;
    public static final int INTENT_GUILD_MESSAGE_REACTIONS = 1 << 10;
    public static final int INTENT_DIRECT_MESSAGES = 1 << 12;
    public static final int INTENT_DIRECT_MESSAGE_REACTIONS = 1 << 13;
    public static final int INTENT_MESSAGE_CONTENT = 1 << 15;

    private final String token;
    private final int intents;
    private final boolean bot;
    private final Handler handler;
    private final Listener listener;
    private final OkHttpClient httpClient =
            new OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build();

    private volatile boolean shouldConnect;
    private volatile boolean running;
    private volatile WebSocket webSocket;
    private volatile int attempt;
    private volatile ScheduledExecutorService heartbeat;
    private volatile boolean heartbeatAcked;
    private volatile long heartbeatSentNanos;
    private final GatewayZlibStream zlib = new GatewayZlibStream();
    private volatile long lastSeq = -1L;
    private volatile String sessionId;
    private volatile String resumeUrl;
    private volatile boolean ready;
    private volatile String subscribedGuild, subscribedChannel;
    private volatile String pendingGuild, pendingChannel;

    /** channelId -> guildId ("" for a DM channel); grouped so guild payloads never mix. */
    private final LinkedHashMap<String, String> activeChannels = new LinkedHashMap<>();

    private final AtomicInteger socketGen = new AtomicInteger();
    private final Runnable reconnectRunnable = this::doConnect;

    public GatewayClient(String rawToken, int intents, Handler handler, Listener listener) {
        this(rawToken, intents, false, handler, listener);
    }

    public GatewayClient(
            String rawToken, int intents, boolean bot, Handler handler, Listener listener) {
        this.token = rawToken;
        this.intents = intents;
        this.bot = bot;
        this.handler = handler;
        this.listener = listener;
    }

    // --- Connection lifecycle ---

    public void connect() {
        if (shouldConnect) return;
        shouldConnect = true;
        attempt = 0;
        doConnect();
    }

    public void shutdown() {
        shouldConnect = false;
        running = false;
        socketGen.incrementAndGet();
        if (handler != null) handler.removeCallbacks(reconnectRunnable);
        if (webSocket != null) {
            webSocket.close(1000, "shutdown");
            webSocket = null;
        }
        stopHeartbeat();
        zlib.end();
    }

    /**
     * Called when the device gets a usable network again. Skips the remaining exponential backoff
     * so a flaky connection recovers immediately instead of waiting up to 30s.
     */
    public void reconnectNow() {
        if (!shouldConnect) return;
        // A socket is already connecting/alive; let the normal failure path handle it.
        if (running && webSocket != null) return;
        if (handler != null) handler.removeCallbacks(reconnectRunnable);
        attempt = 0;
        doConnect();
    }

    private void doConnect() {
        if (!shouldConnect) return;
        running = true;
        attempt++;
        zlib.end();
        stopHeartbeat();
        WebSocket old = webSocket;
        final int gen = socketGen.incrementAndGet();
        if (old != null) {
            try {
                old.cancel();
            } catch (Exception ignored) {
            }
        }
        String url = (resumeUrl != null) ? resumeUrl : DEFAULT_URL;
        Request request =
                new Request.Builder()
                        .url(url)
                        .header("User-Agent", SuperProperties.USER_AGENT)
                        .header("X-Super-Properties", SuperProperties.getBase64())
                        .build();
        webSocket =
                httpClient.newWebSocket(
                        request,
                        new WebSocketListener() {
                            private boolean live() {
                                return gen == socketGen.get();
                            }

                            @Override
                            public void onOpen(WebSocket ws, Response r) {
                                if (live()) GatewayClient.this.onOpen(ws, r);
                            }

                            @Override
                            public void onMessage(WebSocket ws, String t) {
                                if (live()) GatewayClient.this.onMessage(ws, t);
                            }

                            @Override
                            public void onMessage(WebSocket ws, ByteString b) {
                                if (live()) GatewayClient.this.onMessage(ws, b);
                            }

                            @Override
                            public void onClosing(WebSocket ws, int c, String r) {
                                if (live()) GatewayClient.this.onClosing(ws, c, r);
                            }

                            @Override
                            public void onFailure(WebSocket ws, Throwable t, Response r) {
                                if (live()) GatewayClient.this.onFailure(ws, t, r);
                            }
                        });
    }

    private void scheduleReconnect(String reason) {
        if (!shouldConnect) return;
        long backoff = Math.min(MAX_BACKOFF_MS, 1000L << Math.min(attempt, 5));
        backoff += (long) (Math.random() * 750);
        if (handler != null) {
            handler.removeCallbacks(reconnectRunnable);
            handler.postDelayed(reconnectRunnable, backoff);
        }
    }

    // --- Guild subscriptions ---

    public void subscribeToGuild(String guildId, String channelId) {
        if (bot) return;
        synchronized (activeChannels) {
            if (channelId != null) {
                activeChannels.remove(channelId);
                activeChannels.put(channelId, guildId == null ? "" : guildId);
                // Keep the set bounded without evicting a channel we are actively opening.
                while (activeChannels.size() > 20) {
                    Iterator<String> it = activeChannels.keySet().iterator();
                    if (!it.hasNext()) break;
                    String oldest = it.next();
                    if (oldest.equals(channelId) && activeChannels.size() > 1) {
                        it.next();
                        it.remove();
                    } else {
                        it.remove();
                    }
                }
            }
        }

        if (!ready) {
            pendingGuild = guildId;
            pendingChannel = channelId;
            return;
        }
        sendSubscription(guildId, channelId);
    }

    /** Re-sends one OP 14 per guild group (plus a null-guild payload for DM channels). */
    private void sendSubscription(String guildId, String channelId) {
        if (bot || !ready) return;
        String group = guildId == null ? "" : guildId;
        JSONObject channelsPayload = new JSONObject();
        List<String> channels = new ArrayList<>();
        synchronized (activeChannels) {
            for (Map.Entry<String, String> e : activeChannels.entrySet()) {
                if (group.equals(e.getValue())) channels.add(e.getKey());
            }
        }
        try {
            for (String ch : channels) {
                channelsPayload.put(ch, new JSONArray().put(new JSONArray().put(0).put(99)));
            }
        } catch (JSONException ignored) {
        }
        send(
                OP_GUILD_SUBSCRIBE,
                obj(
                        "guild_id",
                        guildId == null ? JSONObject.NULL : guildId,
                        "typing",
                        true,
                        "activities",
                        true,
                        "threads",
                        true,
                        "channels",
                        channelsPayload));
        subscribedGuild = guildId;
        subscribedChannel = channelId;
    }

    public void unsubscribeChannel(String guildId, String channelId) {
        if (bot || channelId == null) return;
        synchronized (activeChannels) {
            activeChannels.remove(channelId);
        }
        if (ready) sendSubscription(guildId, null);
    }

    public boolean requestMemberRanges(String guildId, String channelId, int startIndex) {
        if (bot || !ready || guildId == null || channelId == null) return false;
        LinkedHashSet<Integer> starts = new LinkedHashSet<>();
        starts.add(0);
        starts.add(startIndex);
        starts.add(startIndex + 100);
        if (startIndex == 0) starts.add(200);
        JSONArray ranges = new JSONArray();
        for (int s : starts) ranges.put(new JSONArray().put(s).put(s + 99));
        send(
                OP_GUILD_SUBSCRIBE,
                obj(
                        "guild_id",
                        guildId,
                        "typing",
                        true,
                        "activities",
                        true,
                        "threads",
                        true,
                        "members",
                        obj(channelId, ranges)));
        return true;
    }

    public void resetSubscriptionCache() {
        subscribedGuild = null;
        subscribedChannel = null;
    }

    // --- Presence ---

    /**
     * Replaces the activity list shown on this account's Discord profile. Pass {@code null} (or an
     * empty array) to clear it. Only applies once the gateway is READY, so callers should re-apply
     * their presence from the READY handler as well.
     */
    public void setActivities(JSONArray activities) {
        if (!ready) return;
        JSONObject d =
                obj(
                        "since",
                        JSONObject.NULL,
                        "activities",
                        activities == null ? new JSONArray() : activities,
                        "status",
                        "online",
                        "afk",
                        false);
        send(OP_PRESENCE_UPDATE, d);
    }

    public String getSessionId() {
        return sessionId;
    }

    @Override
    public void onOpen(WebSocket webSocket, Response response) {
        // Do not reset the backoff here: a socket can open and then fail identification.
        // attempt is reset when READY/RESUMED arrives.
    }

    @Override
    public void onMessage(WebSocket webSocket, String text) {
        handlePayload(text);
    }

    @Override
    public void onMessage(WebSocket webSocket, ByteString bytes) {
        try {
            String json = zlib.feed(bytes.toByteArray());
            if (json != null) handlePayload(json);
        } catch (DataFormatException e) {
            closeAndReconnect(webSocket, "zlib corruption");
        }
    }

    @Override
    public void onClosing(WebSocket webSocket, int code, String reason) {
        webSocket.close(1000, null);
        // Fatal auth/intent close codes: don't hammer the gateway with a token that cannot work.
        if (code == 4004 || (code >= 4010 && code <= 4014)) shouldConnect = false;
        onDisconnected("closed (" + code + (reason == null ? "" : ": " + reason) + ")");
    }

    @Override
    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
        String msg = t.getMessage() != null ? t.getMessage() : t.toString();
        onDisconnected("failure: " + msg);
    }

    private void closeAndReconnect(WebSocket ws, String reason) {
        if (ws != null) {
            try {
                ws.close(4000, reason);
            } catch (Exception ignored) {
            }
        }
        onDisconnected(reason);
    }

    private void onDisconnected(String reason) {
        running = false;
        ready = false;
        stopHeartbeat();
        if (handler != null && shouldConnect) handler.post(() -> listener.onDisconnected(reason));
        scheduleReconnect(reason);
    }

    private void handlePayload(String raw) {
        try {
            JSONObject p = new JSONObject(raw);
            JSONObject d = p.optJSONObject("d");
            switch (p.optInt("op", -1)) {
                case OP_HELLO:
                    onHello(d);
                    break;
                case OP_HEARTBEAT:
                    sendHeartbeat();
                    break;
                case OP_HEARTBEAT_ACK:
                    heartbeatAcked = true;
                    long sent = heartbeatSentNanos;
                    if (sent > 0L) {
                        heartbeatSentNanos = 0L;
                    }
                    break;
                case OP_RECONNECT:
                    closeAndReconnect(webSocket, "op7 reconnect");
                    break;
                case OP_INVALID_SESSION:
                    if (!p.optBoolean("d", false)) dropSession();
                    closeAndReconnect(webSocket, "op9 invalid session");
                    break;
                case OP_DISPATCH:
                    onDispatch(p, d);
                    break;
            }
        } catch (Exception ignored) {
        }
    }

    private void onHello(JSONObject d) {
        long interval =
                d != null
                        ? d.optLong("heartbeat_interval", DEFAULT_HEARTBEAT_INTERVAL_MS)
                        : DEFAULT_HEARTBEAT_INTERVAL_MS;
        startHeartbeat(interval);
        if (sessionId != null && lastSeq >= 0) {
            send(OP_RESUME, obj("token", token, "session_id", sessionId, "seq", lastSeq));
            return;
        }
        JSONObject props =
                bot
                        ? obj("os", "linux", "browser", "Aegires", "device", "Aegires")
                        : obj(
                                "os", "Android",
                                "browser", "Discord Android",
                                "device", "Discord Android",
                                "system_locale", "en-US",
                                "client_version", SuperProperties.CLIENT_VERSION,
                                "release_channel", "google-play",
                                "client_build_number", SuperProperties.CLIENT_BUILD);
        JSONObject identify =
                bot
                        ? obj("token", token, "intents", intents, "properties", props)
                        : obj(
                                "token", token,
                                "intents", intents,
                                "properties", props,
                                "capabilities", CAPABILITIES,
                                "client_state",
                                        obj(
                                                "guild_versions",
                                                new JSONObject(),
                                                "api_code_version",
                                                0));
        send(OP_IDENTIFY, identify);
    }

    private void onDispatch(JSONObject p, JSONObject d) {
        if (!p.isNull("s")) lastSeq = p.optLong("s", lastSeq);
        String type = p.optString("t", "");
        boolean isReady = "READY".equals(type);
        if (isReady || "RESUMED".equals(type)) {
            if (isReady && d != null) {
                if (!d.isNull("session_id")) sessionId = d.optString("session_id");
                if (!d.isNull("resume_gateway_url"))
                    resumeUrl =
                            d.optString("resume_gateway_url")
                                    + "/?v=10&encoding=json&compress=zlib-stream";
            }
            resetSubscriptionCache();
            ready = true;
            attempt = 0;

            if (!bot) {
                Set<String> guildGroups = new HashSet<>();
                synchronized (activeChannels) {
                    guildGroups.addAll(activeChannels.values());
                }
                if (pendingGuild != null) guildGroups.add(pendingGuild);
                for (String group : guildGroups) {
                    sendSubscription(group.isEmpty() ? null : group, null);
                }
            }

            handler.post(() -> listener.onReady(d));
        }
        handler.post(() -> listener.onDispatch(type, d));
    }

    private void dropSession() {
        sessionId = null;
        resumeUrl = null;
        lastSeq = -1L;
        resetSubscriptionCache();
    }

    private void sendHeartbeat() {
        heartbeatSentNanos = System.nanoTime();
        send(OP_HEARTBEAT, lastSeq < 0 ? null : lastSeq);
    }

    // --- Heartbeat ---

    private void startHeartbeat(long intervalMs) {
        stopHeartbeat();
        heartbeatAcked = true;
        ScheduledExecutorService ex = Executors.newSingleThreadScheduledExecutor();
        heartbeat = ex;
        long jitter = (long) (intervalMs * Math.random());
        ex.scheduleWithFixedDelay(
                () -> {
                    if (!running) return;
                    if (!heartbeatAcked) {
                        closeAndReconnect(webSocket, "heartbeat timeout");
                        return;
                    }
                    heartbeatAcked = false;
                    sendHeartbeat();
                },
                jitter,
                intervalMs,
                TimeUnit.MILLISECONDS);
    }

    private void stopHeartbeat() {
        ScheduledExecutorService ex = heartbeat;
        heartbeat = null;
        if (ex != null) ex.shutdownNow();
    }

    private void send(int op, Object d) {
        WebSocket ws = webSocket;
        if (ws == null) return;
        JSONObject p = obj("op", op, "d", d == null ? JSONObject.NULL : d);
        ws.send(p.toString());
    }

    private static JSONObject obj(Object... keyValues) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i < keyValues.length; i += 2)
                o.put((String) keyValues[i], keyValues[i + 1]);
        } catch (JSONException e) {
            throw new IllegalArgumentException(e);
        }
        return o;
    }
}
