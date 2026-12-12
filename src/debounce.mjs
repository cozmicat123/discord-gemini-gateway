// Merges rapid consecutive messages per channel into a single human-paced batch.
export class ChannelDebouncer {
  constructor({ ms = 1800, directMs = 800, maxMs = 5000, onFlush }) {
    this.ms = ms;
    this.directMs = directMs;
    this.maxMs = maxMs;
    this.onFlush = onFlush;
    this.pending = new Map(); // channelId -> state
  }

  push(channelId, messageId, { direct = false, authorId = null, now = Date.now() } = {}) {
    let st = this.pending.get(channelId);
    if (!st) {
      st = {
        channelId,
        messageIds: [],
        authorIds: new Set(),
        hasDirect: false,
        firstAt: now,
        lastAt: now,
        timer: null,
      };
      this.pending.set(channelId, st);
    }

    if (messageId && !st.messageIds.includes(messageId)) {
      st.messageIds.push(messageId);
    }
    if (authorId) st.authorIds.add(authorId);
    if (direct) st.hasDirect = true;
    st.lastAt = now;

    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }

    const baseDelay = st.hasDirect ? this.directMs : this.ms;
    const elapsed = Math.max(0, now - st.firstAt);
    const remainingMax = Math.max(0, this.maxMs - elapsed);
    const delay = Math.min(baseDelay, remainingMax);

    if (delay <= 0) {
      this._flush(channelId);
      return;
    }

    st.timer = setTimeout(() => this._flush(channelId), delay);
  }

  _flush(channelId) {
    const st = this.pending.get(channelId);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    this.pending.delete(channelId);
    this.onFlush({
      channelId: st.channelId,
      messageIds: st.messageIds,
      authorIds: [...st.authorIds],
      hasDirect: st.hasDirect,
      firstAt: st.firstAt,
      lastAt: st.lastAt,
    });
  }

  cancelAll() {
    for (const st of this.pending.values()) {
      if (st.timer) clearTimeout(st.timer);
    }
    this.pending.clear();
  }
}
