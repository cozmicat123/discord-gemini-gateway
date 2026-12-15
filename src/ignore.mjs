import fs from "node:fs";
import path from "node:path";

import { SNOWFLAKE_RE } from "./config.mjs";

// Persistent local ignore list (.run/ignored.json) with lightweight mtime sync for live CLI edits.
export class IgnoreStore {
  constructor({ filePath = null, initialIds = [] } = {}) {
    this.filePath = filePath;
    this.entries = new Map(); // userId -> { id, label, addedAt }
    this._mtimeMs = 0;
    this._lastStatAt = 0;

    for (const raw of initialIds || []) {
      const id = String(raw || "").trim();
      if (SNOWFLAKE_RE.test(id)) {
        this.entries.set(id, { id, label: null, addedAt: new Date().toISOString() });
      }
    }
    this._loadFromDisk(true);
  }

  _loadFromDisk(force = false) {
    if (!this.filePath) return;
    const now = Date.now();
    if (!force && now - this._lastStatAt < 2000) return;
    this._lastStatAt = now;
    try {
      if (!fs.existsSync(this.filePath)) {
        if (this._mtimeMs !== 0) {
          this.entries.clear();
          this._mtimeMs = 0;
        }
        return;
      }
      const st = fs.statSync(this.filePath);
      if (!force && st.mtimeMs === this._mtimeMs) return;
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      const next = new Map();
      const list = Array.isArray(data?.users) ? data.users : Array.isArray(data) ? data : [];
      for (const item of list) {
        const id = typeof item === "string" ? item.trim() : String(item?.id || "").trim();
        if (!SNOWFLAKE_RE.test(id)) continue;
        next.set(id, {
          id,
          label: typeof item === "object" && item?.label ? String(item.label).slice(0, 64) : null,
          addedAt: typeof item === "object" && item?.addedAt ? String(item.addedAt) : null,
        });
      }
      this.entries = next;
      this._mtimeMs = st.mtimeMs;
    } catch {
      // Keep existing in-memory set on transient read/parse failure.
    }
  }

  _saveToDisk() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const payload = {
      updatedAt: new Date().toISOString(),
      users: [...this.entries.values()],
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.filePath);
    try {
      this._mtimeMs = fs.statSync(this.filePath).mtimeMs;
      this._lastStatAt = Date.now();
    } catch {}
  }

  has(userId) {
    if (!userId) return false;
    this._loadFromDisk(false);
    return this.entries.has(String(userId));
  }

  add(userId, label = null) {
    const id = String(userId || "").trim();
    if (!SNOWFLAKE_RE.test(id)) return false;
    this._loadFromDisk(true);
    const existed = this.entries.has(id);
    this.entries.set(id, {
      id,
      label: label ? String(label).trim().slice(0, 64) : this.entries.get(id)?.label || null,
      addedAt: new Date().toISOString(),
    });
    this._saveToDisk();
    return !existed;
  }

  remove(userId) {
    const id = String(userId || "").trim();
    if (!id) return false;
    this._loadFromDisk(true);
    const removed = this.entries.delete(id);
    if (removed) this._saveToDisk();
    return removed;
  }

  list() {
    this._loadFromDisk(false);
    return [...this.entries.values()];
  }

  size() {
    this._loadFromDisk(false);
    return this.entries.size;
  }
}
