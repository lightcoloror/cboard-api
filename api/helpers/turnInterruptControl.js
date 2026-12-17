'use strict';

const { indexedCollection, expiryIndex, duplicateKey, durableWrite } = require('./mongoPersistence');

const TURN_RETENTION_MS = 48 * 60 * 60 * 1000;

function turnError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function validateTurn({ accountScope, turnId, generation }) {
  if (!validId(accountScope) || !validId(turnId) ||
    !Number.isSafeInteger(generation) || generation < 0 ||
    generation >= Number.MAX_SAFE_INTEGER) {
    throw turnError(400, 'INVALID_TURN');
  }
}

function assertSameOperation(previous, { turnId, generation }) {
  if (previous.turnId !== turnId || previous.generation !== generation) {
    throw turnError(409, 'INTERRUPT_OPERATION_CONFLICT');
  }
}

function createMemoryTurnInterruptStorage({
  now = Date.now, retentionMs = TURN_RETENTION_MS, maxOperations = 100000, maxOperationsPerAccount = 4096
} = {}) {
  const floors = new Map();
  const operations = new Map();
  const operationsByAccount = new Map();
  const keyFor = (accountScope, id) => JSON.stringify([accountScope, id]);
  let nextCleanup = 0;

  function removeOperation(key, operation) {
    operations.delete(key);
    const account = operationsByAccount.get(operation.accountScope);
    account.delete(key);
    if (!account.size) operationsByAccount.delete(operation.accountScope);
  }

  function cleanup(time) {
    if (time < nextCleanup) return;
    for (const [key, operation] of operations) {
      if (operation.expiresAt <= time) removeOperation(key, operation);
    }
    for (const [key, floor] of floors) {
      if (floor.expiresAt <= time) floors.delete(key);
    }
    nextCleanup = time + 60000;
  }

  function readFloor({ accountScope, turnId }) {
    const time = now();
    cleanup(time);
    const floor = floors.get(keyFor(accountScope, turnId));
    return floor?.expiresAt > time ? floor.floorGeneration : 0;
  }

  function interrupt({ accountScope, turnId, generation, opId }) {
    const time = now();
    cleanup(time);
    const key = keyFor(accountScope, opId);
    const previous = operations.get(key);
    const live = previous?.expiresAt > time;
    if (live) assertSameOperation(previous, { turnId, generation });
    if (previous) removeOperation(key, previous);

    const expiresAt = live ? previous.expiresAt : time + retentionMs;
    const operation = { accountScope, turnId, generation, expiresAt };
    const account = operationsByAccount.get(accountScope) || new Map();
    operationsByAccount.set(accountScope, account);
    operations.set(key, operation);
    account.set(key, operation);
    if (account.size > maxOperationsPerAccount) removeOperation(...account.entries().next().value);
    if (operations.size > maxOperations) removeOperation(...operations.entries().next().value);

    // Operation history is expendable under pressure. A live floor must
    // survive history eviction so a revoked generation cannot become active.
    const floorKey = keyFor(accountScope, turnId);
    const floor = floors.get(floorKey);
    const floorGeneration = Math.max(readFloor({ accountScope, turnId }), generation + 1);
    floors.set(floorKey, { floorGeneration, expiresAt: Math.max(floor?.expiresAt || 0, expiresAt) });
    return floorGeneration;
  }

  return { readFloor, interrupt };
}

function createMongoTurnInterruptStorage(connection, { now = Date.now, retentionMs = TURN_RETENTION_MS } = {}) {
  const floorCollection = indexedCollection(connection, 'turn_floors', [
    [{ accountScope: 1, turnId: 1 }, { unique: true }], expiryIndex
  ]);
  const operationCollection = indexedCollection(connection, 'interrupt_ops', [
    [{ accountScope: 1, opId: 1 }, { unique: true }], expiryIndex
  ]);

  async function readFloor({ accountScope, turnId }) {
    const floors = await floorCollection();
    const row = await floors.findOne(
      { accountScope, turnId, expiresAt: { $gt: new Date(now()) } }, { readPreference: 'primary' }
    );
    return row?.expiresAt > now() ? row.floorGeneration : 0;
  }

  async function interrupt({ accountScope, turnId, generation, opId }) {
    const [operations, floors] = await Promise.all([operationCollection(), floorCollection()]);
    const key = { accountScope, opId };
    const time = new Date(now());
    const expiresAt = new Date(+time + retentionMs);
    await operations.deleteOne({ ...key, expiresAt: { $lte: time } }, durableWrite);
    // Recording the operation before the floor lets an identical retry
    // complete the advance if the first process exits between these writes.
    for (let retry = 0; retry < 5; retry++) {
      await operations.updateOne(key, { $setOnInsert: { turnId, generation, expiresAt } }, { ...durableWrite, upsert: true })
        .catch(duplicateKey);
      const operation = await operations.findOne({ ...key, expiresAt: { $gt: time } }, { readPreference: 'primary' });
      if (!operation) continue;
      assertSameOperation(operation, { turnId, generation });

      const floorKey = { accountScope, turnId };
      await floors.deleteOne({ ...floorKey, expiresAt: { $lte: time } }, durableWrite);
      const advance = { $max: { floorGeneration: generation + 1, expiresAt: operation.expiresAt } };
      try {
        await floors.updateOne(floorKey, advance, { ...durableWrite, upsert: true });
      } catch (error) {
        duplicateKey(error);
        continue;
      }
      return Math.max(generation + 1, await readFloor(floorKey));
    }
    throw turnError(503, 'TURN_STORAGE_UNAVAILABLE');
  }

  return { readFloor, interrupt };
}

function createTurnInterruptControl({ storage, ...options } = {}) {
  const adapter = storage || createMemoryTurnInterruptStorage(options);

  async function interruptTurn(input) {
    validateTurn(input);
    const { opId, playedPrefix } = input;
    if (!validId(opId) || (playedPrefix !== undefined &&
      !(typeof playedPrefix === 'string' && playedPrefix.length <= 1024) &&
      !(Number.isSafeInteger(playedPrefix) && playedPrefix >= 0))) {
      throw turnError(400, 'INVALID_INTERRUPT_OPERATION');
    }
    return { revoked: true, opId, activeFloorGeneration: await adapter.interrupt(input) };
  }

  async function assertTurnStillActive(input) {
    validateTurn(input);
    const activeFloorGeneration = await adapter.readFloor(input);
    if (input.generation < activeFloorGeneration) {
      throw Object.assign(turnError(409, 'TURN_REVOKED'), { activeFloorGeneration });
    }
  }

  return { interruptTurn, assertTurnStillActive };
}

module.exports = {
  createTurnInterruptControl, createMemoryTurnInterruptStorage, createMongoTurnInterruptStorage,
  turnError, validId, validateTurn
};
