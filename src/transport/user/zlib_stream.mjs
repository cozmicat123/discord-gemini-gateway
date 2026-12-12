import zlib from "node:zlib";

// Streaming zlib-stream frame decoder matching reference/aegires-api/GatewayZlibStream.java
export class GatewayZlibStream {
  constructor(onMessage, onError, onHandlerError = null) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.onHandlerError = onHandlerError;
    this._resetState();
  }

  _resetState() {
    if (this.inflater) {
      try {
        this.inflater.removeAllListeners();
        this.inflater.close();
      } catch {}
    }
    this.inflater = zlib.createInflate();
    this.outChunks = [];
    this.queue = [];
    this.processing = false;
    this.tail = 0;
    this.gen = (this.gen || 0) + 1;

    const myGen = this.gen;
    this.inflater.on("data", (chunk) => {
      if (myGen !== this.gen) return;
      this.outChunks.push(chunk);
    });
    this.inflater.on("error", (err) => {
      if (myGen !== this.gen) return;
      this.onError(err);
    });
  }

  feed(buf) {
    const chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (chunk.length === 0) return;
    this.queue.push(chunk);
    if (!this.processing) this._drain();
  }

  _drain() {
    if (this.processing) return;
    this.processing = true;
    const myGen = this.gen;

    const step = () => {
      if (myGen !== this.gen || this.queue.length === 0) {
        this.processing = false;
        return;
      }
      const chunk = this.queue.shift();
      for (let i = 0; i < chunk.length; i++) {
        this.tail = ((this.tail << 8) | chunk[i]) >>> 0;
      }
      const isComplete = this.tail === 0x0000ffff;
      this.inflater.write(chunk, (wErr) => {
        if (myGen !== this.gen) return;
        if (wErr) {
          this.processing = false;
          this.onError(wErr);
          return;
        }
        if (!isComplete) {
          step();
          return;
        }
        this.inflater.flush(zlib.constants.Z_SYNC_FLUSH, (fErr) => {
          if (myGen !== this.gen) return;
          if (fErr) {
            this.processing = false;
            this.onError(fErr);
            return;
          }
          const json = Buffer.concat(this.outChunks).toString("utf8");
          this.outChunks = [];
          this.tail = 0;
          try {
            this.onMessage(json);
          } catch (cbErr) {
            if (this.onHandlerError) this.onHandlerError(cbErr);
          }
          step();
        });
      });
    };

    step();
  }

  reset() {
    this._resetState();
  }

  end() {
    this.gen = (this.gen || 0) + 1;
    this.queue = [];
    this.outChunks = [];
    this.processing = false;
    this.tail = 0;
    if (this.inflater) {
      try {
        this.inflater.removeAllListeners();
        this.inflater.close();
      } catch {}
      this.inflater = null;
    }
  }
}
