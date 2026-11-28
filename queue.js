/**
 * Batch collector and per-chat queue for passport OCR processing.
 * Collects bursts of photos (albums or rapid consecutive sends) per chat,
 * then passes the entire batch to batchHandler so all photos run in parallel
 * and results are delivered together after all photos complete.
 */

class PassportQueue {
  constructor(batchHandler, options = {}) {
    this.batchHandler = batchHandler;
    this.debounceMs = typeof options.debounceMs === "number" ? options.debounceMs : 1000;
    this.pendingByChat = new Map(); // chatId -> { items, timer }
    this.chatQueues = new Map(); // chatId -> Array<Array<item>>
    this.activeChats = new Set(); // chatIds currently processing a batch
  }

  /**
   * Collect an incoming photo or image document for a chat.
   * Waits `debounceMs` after the last image in a burst arrives before
   * starting the batch, ensuring all 10+ photos are grouped together.
   */
  collectPhoto(item) {
    const { chatId } = item;
    if (!this.pendingByChat.has(chatId)) {
      this.pendingByChat.set(chatId, {
        items: [],
        timer: null,
      });
    }

    const pending = this.pendingByChat.get(chatId);
    pending.items.push(item);

    if (pending.timer) {
      clearTimeout(pending.timer);
    }

    pending.timer = setTimeout(() => {
      this.pendingByChat.delete(chatId);
      const total = pending.items.length;
      const batchItems = pending.items.map((it, idx) => ({
        ...it,
        index: idx + 1,
        total,
      }));

      console.log(`[Queue] Batch collected for chat ${chatId}: ${total} photo(s).`);
      this.enqueueBatch(chatId, batchItems);
    }, this.debounceMs);
  }

  /**
   * Enqueue a ready batch for a chat (batches within the same chat run one after another,
   * while photos inside each batch are processed in parallel by batchHandler).
   */
  enqueueBatch(chatId, batchItems) {
    if (!batchItems || batchItems.length === 0) return;

    if (!this.chatQueues.has(chatId)) {
      this.chatQueues.set(chatId, []);
    }
    this.chatQueues.get(chatId).push(batchItems);
    this._processNextBatch(chatId);
  }

  async _processNextBatch(chatId) {
    if (this.activeChats.has(chatId)) return;

    const queue = this.chatQueues.get(chatId);
    if (!queue || queue.length === 0) {
      this.chatQueues.delete(chatId);
      return;
    }

    this.activeChats.add(chatId);
    const currentBatch = queue.shift();

    try {
      await this.batchHandler(currentBatch);
    } catch (err) {
      console.error(`[Queue] Error processing batch for chat ${chatId}:`, err);
    } finally {
      this.activeChats.delete(chatId);
      setImmediate(() => this._processNextBatch(chatId));
    }
  }

  /**
   * Get count of queued batches waiting across all chats
   */
  get pendingBatchCount() {
    let total = 0;
    for (const q of this.chatQueues.values()) {
      total += q.length;
    }
    return total;
  }
}

module.exports = PassportQueue;
