'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function getUtcDailyWindow(now = new Date()) {
  const date = new Date(now);
  return {
    key: `${date.toISOString().slice(0, 10)}:global`,
    retryAfter: Math.max(1, Math.ceil((DAY_MS - date.getTime() % DAY_MS) / 1000))
  };
}

function createGlobalDailyBudget(storeClient, collectionName, limit) {
  const collection = storeClient.collection(collectionName);
  return {
    async consume(key, amount) {
      if (amount > limit) return false;
      try {
        await collection.updateOne(
          { _id: key },
          { $setOnInsert: { consumed: 0 } },
          { upsert: true }
        );
      } catch (error) {
        // A parallel process may have initialized today's unique _id.
        if (error.code !== 11000) throw error;
      }
      const result = await collection.updateOne(
        { _id: key, consumed: { $lte: limit - amount } },
        { $inc: { consumed: amount } }
      );
      return (result.matchedCount ?? result.n) === 1;
    },

    async adjust(key, difference) {
      if (!difference) return;
      const filter = { _id: key };
      if (difference < 0) filter.consumed = { $gte: -difference };
      const result = await collection.updateOne(filter, { $inc: { consumed: difference } });
      if ((result.matchedCount ?? result.n) !== 1) {
        throw new Error('Daily budget reservation could not be adjusted');
      }
    }
  };
}

module.exports = { createGlobalDailyBudget, getUtcDailyWindow };
