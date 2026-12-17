'use strict';

module.exports = function webCorsOptions(env = process.env) {
  return {
    origin: [
      env.CBOARD_APP_URL,
      env.CBOARD_BETA_APP_URL,
      env.CBOARD_IOS_APP_URL,
      env.CBUILDER_APP_URL
    ].filter(Boolean),
    exposedHeaders: [
      'Request-Context',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'Retry-After',
      'X-Monthly-Quota-Limit',
      'X-Monthly-Quota-Remaining',
      'X-RateLimit-Scope'
    ]
  };
};
