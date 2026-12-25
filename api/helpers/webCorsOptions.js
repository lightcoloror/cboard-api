'use strict';

const APP_EXPOSED_HEADERS = [
  'Upload-Offset',
  'Upload-Length',
  'Upload-Status',
  'Audio-Receipt',
  'Recognition-Id',
  'Recognition-Status'
];

function webCorsOptions(env = process.env) {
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
}

function createAppCorsOptions(env = process.env) {
  const base = webCorsOptions(env);
  return {
    ...base,
    exposedHeaders: [...new Set([...base.exposedHeaders, ...APP_EXPOSED_HEADERS])]
  };
}

webCorsOptions.APP_EXPOSED_HEADERS = APP_EXPOSED_HEADERS;
webCorsOptions.createAppCorsOptions = createAppCorsOptions;

module.exports = webCorsOptions;
