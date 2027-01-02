'use strict';

require('dotenv-defaults').config();

const appInsights = require('applicationinsights');

const cors = require('cors');
const express = require('express');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');
const https = require('https');
const pem = require('pem');
const bodyParser = require('body-parser');
const auth = require('./api/helpers/auth');
const swaggerConfig = YAML.load('./api/swagger/swagger.yaml');
const { validateMediaRoot } = require('./api/helpers/accountMediaStorage');
const { accountMediaSwaggerMetadata } = require('./api/helpers/accountMediaMultipart');
const { uploadAccountMedia } = require('./api/controllers/media');
const accountMediaRoot = process.env.BETA_ACCOUNT_MEDIA_ROOT;
if (accountMediaRoot) validateMediaRoot(accountMediaRoot, { create: true });
const db = require('./db');
const session = require('express-session');
const MongoStore = require('connect-mongo')(session);
const User = require('./api/models/User');
const Facebook = require('./api/passport/facebook');
const Google = require('./api/passport/google');
const GoogleToken = require('./api/passport/googleToken');
const FacebookToken = require('./api/passport/facebookToken');
const Apple = require('./api/passport/apple');
const morgan = require('morgan');
const { createHttpLogFormat, registerHttpLoggerTokens } = require('./api/helpers/httpLogger');
const config = require('./config');
const {
  createCommunicationEnhancementRateLimitMiddleware
} = require('./api/helpers/communicationEnhancementRateLimit');
const {
  createCommunicationAiTokenQuotaMiddleware
} = require('./api/helpers/communicationAiTokenQuota');
const {
  createPublicCostRouteRateLimitMiddleware
} = require('./api/helpers/publicCostRouteRateLimit');
const {
  configureApplicationInsights
} = require('./api/helpers/applicationInsightsPrivacy');
const { createTrustedProxyTrust } = require('./api/helpers/trustedProxy');
const { createHttpErrorHandler } = require('./api/helpers/httpErrorResponse');
const webCorsOptions = require('./api/helpers/webCorsOptions');
const { createAudioUploadRouter, createCommunicationTurnMiddleware } = require('./api/controllers/audioUploads');
const { createAudioUploadSessionStore } = require('./api/helpers/audioUploadSessionStore');
const { createTurnInterruptControl, createMongoTurnInterruptStorage } = require('./api/helpers/turnInterruptControl');
const { createMongoAudioUploadStorage } = require('./api/helpers/mongoAudioUploadStorage');
const { createMongoAssetBaselineStorage } = require('./api/helpers/pictogramAssetIdentity');
const { createPictogramSearch } = require('./api/helpers/pictogramSearch');
const { fromEnvironment: loadCareEncryption } = require('./api/helpers/careCrypto');
const {
  createCommunicationOmniAudioProvider
} = require('./api/helpers/communicationOmniAudioProvider');
const { createClientErrorsRouter } = require('./api/helpers/clientErrors');
const { getCommunicationDialectAsrProvider } = require('./api/controllers/gpt');

const OMNI_AUDIO_ENV_KEYS = [
  'COMMUNICATION_OMNI_AUDIO_ENABLED',
  'COMMUNICATION_OMNI_AUDIO_API_KEY',
  'COMMUNICATION_OMNI_AUDIO_BASE_URL',
  'COMMUNICATION_OMNI_AUDIO_MODEL',
  'COMMUNICATION_OMNI_AUDIO_TIMEOUT_MS',
  'DASHSCOPE_API_KEY'
];
let cachedOmniAudioProvider = null;
let cachedOmniAudioProviderSignature = null;

function getCommunicationOmniAudioProvider() {
  const signature = OMNI_AUDIO_ENV_KEYS.map(
    key => process.env[key] || ''
  ).join('\n');
  if (signature !== cachedOmniAudioProviderSignature) {
    cachedOmniAudioProvider = createCommunicationOmniAudioProvider();
    cachedOmniAudioProviderSignature = signature;
  }
  return cachedOmniAudioProvider;
}

const app = express();
// Trust only explicitly configured proxy addresses. The default is false so
// client-supplied forwarding headers cannot replace the socket address.
app.set('trust proxy', createTrustedProxyTrust(process.env));
const authenticateBearer = require('./api/helpers/authenticateBearer').createBearerAuthenticator({
  auth, users: User, sessions: require('./api/helpers/deviceSessions')
});

async function authenticateCommunicationBearer(req, token) {
  if (!await authenticateBearer(req, token)) return false;
  if (!req.user.role) {
    // Older users can still select a role via the existing migration path.
    const refreshedUser = await User.ensureBearerRole(req.user);
    if (!refreshedUser) throw new Error('Authentication storage unavailable');
    // Role migration awaits storage. Recheck before admitting the request.
    if (!auth.isTokenCurrentForUser(req.auth, refreshedUser) ||
        !await require('./api/helpers/deviceSessions').valid(req.auth)) {
      delete req.user;
      return false;
    }
    req.user = refreshedUser.toJSON ? refreshedUser.toJSON() : refreshedUser;
  }
  return true;
}

if (config.appInsightConnectionString && config.env === 'production') {
  configureApplicationInsights(appInsights);

  appInsights.defaultClient.context.tags[appInsights.defaultClient.context.keys.cloudRole] = "Cboard API";
  appInsights.start()

  console.log("Application Insights started");
}

swaggerTools.initializeMiddleware(swaggerConfig, async function (middleware) {
  // Mongoose buffers during the initial connection. Keep the selected
  // backend through outages so acknowledged writes and revocations stay shared.
  const mongoSetting = process.env.COMMUNICATION_MONGO_PERSISTENCE;
  const persistence = [1, 2].includes(db.readyState) &&
    (mongoSetting === 'true' || (mongoSetting !== 'false' && config.env !== 'test'));
  const turnControl = createTurnInterruptControl({
    storage: persistence ? createMongoTurnInterruptStorage(db) : undefined
  });
  const audioStorage = persistence ? createMongoAudioUploadStorage(db, { crypto: loadCareEncryption() }) : undefined;
  if (persistence) app.locals.pictogramSearch = createPictogramSearch({
    assetBaselineStorage: createMongoAssetBaselineStorage(db)
  });
  const corsOptions = webCorsOptions();
  app.use(
    cors({
      ...corsOptions,
      exposedHeaders: [
        ...corsOptions.exposedHeaders,
        'Upload-Offset',
        'Upload-Length',
        'Upload-Status',
        'Audio-Receipt',
        'Recognition-Id',
        'Recognition-Status',
        'Retry-After',
        'X-RateLimit-Scope'
      ]
    })
  );

  // Log only request method, fixed route metadata, status, and duration.
  registerHttpLoggerTokens(morgan);
  app.use(morgan(createHttpLogFormat()));

  // Public intake, not account deletion. Default off until separately deployed.
  app.use('/support', require('./api/helpers/supportRequests').createSupportRouter({
    model: require('./api/models/SupportRequest'), storeClient: db, authenticate: authenticateBearer,
    enabled: () => process.env.SUPPORT_REQUESTS_ENABLED === 'true'
  }));
  // Anonymous, strictly whitelisted & sanitized client error intake (<= 8 KB, IP rate-limited).
  app.use('/api/client-errors', createClientErrorsRouter({
    storeClient: db,
    env: process.env,
    environment: config.env
  }));

  app.use(bodyParser.json({ limit: '10mb' }));
  app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
  const enhancementRateLimit = createCommunicationEnhancementRateLimitMiddleware({
    storeClient: db,
    env: process.env,
    environment: config.env
  });
  const aiTokenQuota = createCommunicationAiTokenQuotaMiddleware({
    storeClient: db,
    env: process.env,
    environment: config.env
  });
  const publicCostRouteRateLimit = createPublicCostRouteRateLimitMiddleware({
    storeClient: db,
    env: process.env,
    environment: config.env
  });
  const careAiMetering = require('./api/helpers/careAiMetering').createCareAiMetering();
  app.use('/gpt/communication', createAudioUploadRouter({
    store: createAudioUploadSessionStore({
      turnControl,
      storage: audioStorage,
      authorizeRecording:
        typeof app.locals.authorizeCommunicationRecording === 'function'
          ? app.locals.authorizeCommunicationRecording
          : undefined
    }),
    turnControl,
    authenticateBearer: authenticateCommunicationBearer,
    getAsrProvider: getCommunicationDialectAsrProvider,
    getOmniProvider: getCommunicationOmniAudioProvider,
    meterRecognition: (req, res, next) =>
      enhancementRateLimit(req, res, () =>
        aiTokenQuota(req, res, () => careAiMetering(req, res, next)))
  }));
  const swaggerMetadata = middleware.swaggerMetadata();
  const routeMetadata = accountMediaRoot ? accountMediaSwaggerMetadata(swaggerMetadata) : swaggerMetadata;
  app.use((req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/user' ||
        !req.body || !Object.prototype.hasOwnProperty.call(req.body, 'inviteCode')) {
      return routeMetadata(req, res, next);
    }
    // Swagger metadata can log body parameters when its debug logger is enabled.
    const { inviteCode } = req.body;
    delete req.body.inviteCode;
    return routeMetadata(req, res, error => {
      req.body.inviteCode = inviteCode;
      next(error);
    });
  });
  app.use('/docs', middleware.swaggerUi());
  app.use(
    middleware.swaggerSecurity({
      // Manage token function and authorization in the 'auth' module
      Bearer: async (req, authOrSecDef, token, cb) => {
        let isRequestValid = false;
        let errorMessage = 'Not valid token';
        try {
          if (await authenticateCommunicationBearer(req, token)) {
            errorMessage = 'Not authorized';
            isRequestValid = auth.authorizeRequest(req, req.user);
          }
        } catch (_) {
          const unavailable = new Error('Authentication storage unavailable');
          unavailable.statusCode = 503;
          unavailable.code = 'SESSION_STORAGE_UNAVAILABLE';
          return cb(unavailable);
        }
        if (!isRequestValid) {
          const authorizationError = new Error(errorMessage);
          authorizationError.statusCode = req.user ? 403 : 401;
          authorizationError.code = req.user ? 'USER_ACCESS_FORBIDDEN' : 'LOGIN_REQUIRED';
          cb(authorizationError);
          return
        }

        cb();
      }
    })
  );
  if (accountMediaRoot) {
    app.use((req, res, next) => {
      if (req.swagger?.operation?.operationId !== 'uploadMedia') return next();
      return uploadAccountMedia(req, res);
    });
  }
  app.use(createCommunicationTurnMiddleware(turnControl));
  app.use(publicCostRouteRateLimit);
  app.use(enhancementRateLimit);
  // A daily circuit-breaker rejection must not become a durable Care receipt.
  app.use(aiTokenQuota);
  app.use(careAiMetering);
  //use sessions for tracking logins
  app.use(
    session({
      secret: [config.session.secret, 'work hard'],
      name: 'sessionId',
      resave: true,
      saveUninitialized: false,
      store: new MongoStore({
        mongooseConnection: db
      })
    })
  );
    
  const routerConfig = {
    controllers: './api/controllers',
    useStubs: false,
    ignoreMissingHandlers: true
  };

  app.use(middleware.swaggerRouter(routerConfig));

  app.use(middleware.swaggerUi());
  app.use(createHttpErrorHandler());

  Facebook.configureFacebookStrategy(app);
  Google.configureGoogleStrategy(app);
  GoogleToken.configureGoogleTokenStrategy(app);
  FacebookToken.configureFacebookTokenStrategy(app);
  Apple.configureAppleStrategy(app)
  app.use(require('./api/controllers/user').oauthLoginErrorHandler);
  startServer(app);
});

async function startServer(app) {
  let server = app;

  const HTTPS = process.env.DEV_ENV_WITH_HTTPS
    ? parseInt(process.env.DEV_ENV_WITH_HTTPS, 10)
    : false;
  if (HTTPS) {
    console.log('*** Dev Server = HTTPS Enabled ***');
    try {
      server = await new Promise((resolve, reject) => {
        pem.createCertificate({ days: 365, selfSigned: true }, function (
          err,
          keys
        ) {
          if (err) {
            reject(err);
          }
          server = https.createServer(
            { key: keys.serviceKey, cert: keys.certificate },
            server
          );
          resolve(server);
        });
      });
    } catch (e) {
      console.error('Could not create HTTPS Server:', e);
    }
    console.log('******* HTTPS ********');
  }

  const port = process.env.PORT || 10010;
  const listener = server.listen(port, function () {
    console.log('Started server on port ' + port);
    if (process.env.CARE_NATIVE_SIMULATED_ENABLED === 'true') {
      const stop = require('./api/helpers/careNativeSandbox').startNativeReconciliation();
      listener.once('close', stop);
    }
  });
}

module.exports = app; // for testing
