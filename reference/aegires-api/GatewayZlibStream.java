package a.b.api;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.DataFormatException;
import java.util.zip.Inflater;

/** Streaming zlib decoder for Discord gateway payload frames. */
final class GatewayZlibStream {

    private final Inflater inflater = new Inflater();
    private final ByteArrayOutputStream decoded = new ByteArrayOutputStream(64 * 1024);
    private final byte[] buf = new byte[8192];
    private int tail;

    String feed(byte[] chunk) throws DataFormatException {
        inflater.setInput(chunk);

        int n;
        while ((n = inflater.inflate(buf)) > 0) {
            decoded.write(buf, 0, n);
        }

        // Discord terminates a complete zlib-stream message with 00 00 FF FF.
        // Track a rolling tail so a terminator split across chunks is still detected.
        for (int i = 0; i < chunk.length; i++) {
            tail = (tail << 8) | (chunk[i] & 0xFF);
        }
        if (chunk.length < 4 ? (tail & 0xFFFFFFFFL) != 0x0000FFFFL : tail != 0x0000FFFF) {
            return null;
        }

        String json = new String(decoded.toByteArray(), StandardCharsets.UTF_8);
        decoded.reset();
        tail = 0;
        return json;
    }

    void end() {
        try {
            inflater.reset();
        } catch (Exception ignored) {
        }
        decoded.reset();
        tail = 0;
    }
}
