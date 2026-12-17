'use strict';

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

function createTurnInterruptControl({ maxOperations = 100000, maxOperationsPerAccount = 4096 } = {}) {
  const floors = new Map();
  const operations = new Map();
  const operationCounts = new Map();
  const turnKey = (accountScope, turnId) => JSON.stringify([accountScope, turnId]);

  function interruptTurn(input) {
    validateTurn(input);
    const { accountScope, turnId, generation, opId, playedPrefix } = input;
    if (!validId(opId) || (playedPrefix !== undefined &&
      !(typeof playedPrefix === 'string' && playedPrefix.length <= 1024) &&
      !(Number.isSafeInteger(playedPrefix) && playedPrefix >= 0))) {
      throw turnError(400, 'INVALID_INTERRUPT_OPERATION');
    }

    const opKey = turnKey(accountScope, opId);
    const key = turnKey(accountScope, turnId);
    const previous = operations.get(opKey);
    if (previous && (previous.key !== key || previous.generation !== generation)) {
      throw turnError(409, 'INTERRUPT_OPERATION_CONFLICT');
    }

    if (!previous) {
      const accountCount = operationCounts.get(accountScope) || 0;
      if (operations.size >= maxOperations || accountCount >= maxOperationsPerAccount) {
        // Never evict a floor and accidentally make an old generation active.
        throw turnError(503, 'INTERRUPT_CAPACITY_EXCEEDED');
      }

      const activeFloorGeneration = Math.max(floors.get(key) || 0, generation + 1);
      floors.set(key, activeFloorGeneration);
      operations.set(opKey, { key, generation, playedPrefix });
      operationCounts.set(accountScope, accountCount + 1);
    }

    return { revoked: true, opId, activeFloorGeneration: floors.get(key) };
  }

  function assertTurnStillActive(input) {
    validateTurn(input);
    const activeFloorGeneration = floors.get(turnKey(input.accountScope, input.turnId)) || 0;
    if (input.generation < activeFloorGeneration) {
      throw Object.assign(turnError(409, 'TURN_REVOKED'), { activeFloorGeneration });
    }
  }

  return { interruptTurn, assertTurnStillActive };
}

module.exports = { createTurnInterruptControl, turnError, validId, validateTurn };
