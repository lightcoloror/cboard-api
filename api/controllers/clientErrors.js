'use strict';

const db = require('../../db');
const config = require('../../config');
const { createClientErrorHandler } = require('../helpers/clientErrors');

const defaultHandler = createClientErrorHandler({
  storeClient: db,
  env: process.env,
  environment: config.env
});

function reportClientError(req, res) {
  return defaultHandler(req, res);
}

function getClientErrorSink() {
  return defaultHandler.sink;
}

function resetClientErrorState() {
  defaultHandler.reset();
}

module.exports = {
  getClientErrorSink,
  reportClientError,
  resetClientErrorState
};
