// Keep a bounded history independently from the short legacy stdout/stderr snapshots.
// Cursors are absolute JavaScript string offsets. A sliding window never renumbers data.
const retention = 1_048_576;
export const snapshotLimit = 24_000;

function isLow(text, index) {
  return (text.charCodeAt(index) & 0xfc00) === 0xdc00;
}

export class CliOutput {
  #chunks = [];
  oldestCursor = 0;
  endCursor = 0;

  get length() {
    return this.endCursor - this.oldestCursor;
  }

  append(text) {
    if (!text) return;
    this.endCursor += text.length;
    // Coalesce tiny terminal updates to bound both the history and its bookkeeping.
    const last = this.#chunks.length - 1;
    if (last >= 0 && this.#chunks[last].length + text.length <= 4096) this.#chunks[last] += text;
    else this.#chunks.push(text);
    while (this.length > retention) {
      const head = this.#chunks[0];
      let drop = Math.min(this.length - retention, head.length);
      if (isLow(head, drop)) drop++;
      if (drop === head.length) this.#chunks.shift();
      else this.#chunks[0] = head.slice(drop);
      this.oldestCursor += drop;
    }
  }

  page(requested, limit) {
    const { oldestCursor, endCursor } = this;
    let cursor = Math.max(requested, oldestCursor);
    let skip = cursor - oldestCursor;
    let text = '';
    for (const chunk of this.#chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      // Never split a Unicode pair. Page limits are at least two code units.
      if (!text && isLow(chunk, skip)) {
        cursor++;
        skip++;
      }
      const end = Math.min(chunk.length, skip + limit - text.length);
      const split = isLow(chunk, end);
      text += chunk.slice(skip, split ? end - 1 : end);
      if (split || text.length === limit) break;
      skip = 0;
    }
    const nextCursor = cursor + text.length;
    return { text, cursor, nextCursor, gap: cursor !== requested, hasMore: nextCursor < endCursor, oldestCursor, endCursor };
  }

  tail() {
    return this.page(Math.max(0, this.endCursor - snapshotLimit), snapshotLimit).text;
  }
}
