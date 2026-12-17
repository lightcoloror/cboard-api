'use strict';

// Wait for indexes before accepting writes. Clear failures so transient
// connection and index creation errors can be retried.
function indexedCollection(connection, name, indexes) {
  let ready;
  return () => {
    if (!ready) {
      ready = Promise.resolve().then(async () => {
        const collection = connection.collection(name);
        await Promise.all(indexes.map(([keys, options]) => collection.createIndex(keys, options)));
        return collection;
      }).catch(error => {
        ready = undefined;
        throw error;
      });
    }
    return ready;
  };
}

const expiryIndex = [{ expiresAt: 1 }, { expireAfterSeconds: 0 }];

function duplicateKey(error) {
  if (error.code !== 11000) throw error;
}

const durableWrite = { writeConcern: { w: 'majority' } };

module.exports = { indexedCollection, expiryIndex, duplicateKey, durableWrite };
