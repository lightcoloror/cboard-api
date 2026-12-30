'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const chai = require('chai');
const YAML = require('yamljs');
const {
  parseEnv,
  validateProductionDeployment
} = require('../../scripts/checkProductionDeployment');

const expect = chai.expect;
const projectRoot = path.resolve(__dirname, '../..');

function createEnvironment(overrides = {}) {
  const mongoPassword = 'mongo-password-1234567890abcdef';
  const values = {
    API_DOMAIN: 'api.picinterpreter.test',
    ACME_EMAIL: 'admin@picinterpreter.test',
    BIND_ADDRESS: '0.0.0.0',
    HTTP_PORT: '80',
    HTTPS_PORT: '443',
    CADDYFILE: './Caddyfile',
    DEPLOYMENT_PROJECT_NAME: 'cboard-api-production',
    DEBIAN_MIRROR: 'http://deb.debian.org/debian',
    DEBIAN_SECURITY_MIRROR: 'http://deb.debian.org/debian-security',
    MONGO_USERNAME: 'cboard',
    MONGO_PASSWORD: mongoPassword,
    MONGO_URL:
      `mongodb://cboard:${mongoPassword}@mongo:27017/cboard-api` +
      '?authSource=admin',
    API_SESSION_SECRET: 'session-secret-1234567890-abcdef',
    JWT_SECRET: 'j'.repeat(32),
    AZURE_STORAGE_CONNECTION_STRING:
      'DefaultEndpointsProtocol=https;' +
      'AccountName=picinterpreter;' +
      'AccountKey=abc123abc123abc123abc123abc123abc123;' +
      'EndpointSuffix=core.windows.net',
    PRIVATE_LIBRARY_CONTAINER_NAME: 'cboard-private',
    PHONE_VERIFICATION_REQUIRED: 'true',
    PHONE_VERIFICATION_PROVIDER: 'tencentcloud',
    PHONE_VERIFICATION_HASH_SECRET:
      'phone-verification-secret-1234567890-abcdef',
    PHONE_VERIFICATION_TENCENTCLOUD_SECRET_ID: 'least-privilege-id',
    PHONE_VERIFICATION_TENCENTCLOUD_SECRET_KEY: 'least-privilege-key',
    PHONE_VERIFICATION_TENCENTCLOUD_SMS_SDK_APP_ID: '1400123456',
    PHONE_VERIFICATION_TENCENTCLOUD_SMS_SIGN_NAME: '图语家',
    PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_ID: '123456',
    PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_PARAMETERS: 'code,minutes',
    COMMUNICATION_ENHANCEMENT_RATE_LIMIT_ENABLED: 'true',
    COMMUNICATION_ENHANCEMENT_POINTS_PER_MINUTE: '15',
    COMMUNICATION_ENHANCEMENT_MONTHLY_POINTS: '300',
    COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS: '3000',
    COMMUNICATION_AI_TOKEN_QUOTA_ENABLED: 'true',
    COMMUNICATION_AI_MONTHLY_TOKEN_QUOTA: '200000',
    COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA: '2000000',
    PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '100',
    COMMUNICATION_AI_TEXT_TOKEN_RESERVATION: '4096',
    COMMUNICATION_AI_IMAGE_TOKEN_RESERVATION: '32768',
    ...overrides
  };

  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function runChecker(overrides, options = {}) {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'cboard-production-config-')
  );
  const envPath = path.join(tempRoot, '.env.production');
  fs.writeFileSync(envPath, createEnvironment(overrides));
  try {
    return validateProductionDeployment({
      environmentPath: envPath,
      ...options
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe('Production deployment checker', function() {
  it('passes authentication mail settings through compose using production config names', function() {
    const compose = YAML.load(
      path.join(projectRoot, 'deploy/docker-compose.production.yml')
    );
    expect(compose.services.api.environment.EMAIL_FROM).to.equal(
      '${EMAIL_FROM:-}'
    );
    expect(compose.services.api.environment.AUTH_EMAIL_APP_URL).to.equal(
      '${AUTH_EMAIL_APP_URL:-}'
    );

    const configPath = require.resolve('../../config/env/production');
    const previousFrom = process.env.EMAIL_FROM;
    const previousOrigin = process.env.AUTH_EMAIL_APP_URL;
    process.env.EMAIL_FROM = 'auth@example.test';
    process.env.AUTH_EMAIL_APP_URL = 'https://app.example.test';
    delete require.cache[configPath];
    try {
      const productionConfig = require(configPath);
      expect(productionConfig.emailTransport.from).to.equal('auth@example.test');
      expect(productionConfig.AUTH_EMAIL_APP_URL).to.equal(
        'https://app.example.test'
      );
    } finally {
      if (previousFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = previousFrom;
      if (previousOrigin === undefined) delete process.env.AUTH_EMAIL_APP_URL;
      else process.env.AUTH_EMAIL_APP_URL = previousOrigin;
      delete require.cache[configPath];
    }
  });

  it('rejects the shipped JWT placeholder outside example mode', function() {
    const template = fs.readFileSync(
      path.join(projectRoot, 'deploy/.env.production.example'),
      'utf8'
    );
    const { JWT_SECRET } = parseEnv(template);
    expect(runChecker({ JWT_SECRET })).to.include(
      'JWT_SECRET still contains a placeholder value.'
    );
    expect(runChecker({ JWT_SECRET: 'j'.repeat(31) })).to.include(
      'JWT_SECRET must contain at least 32 characters.'
    );
  });

  it('accepts an explicit private Azure library configuration', function() {
    const errors = runChecker();

    expect(errors).to.deep.equal([]);
  });

  it('rejects external Mongo targets disguised in query values and ambiguous authentication', function() {
    const authority = 'cboard:mongo-password-1234567890abcdef@mongo:27017/';
    for (const uri of [
      `mongodb://other:password@external.invalid:27017/db?authSource=admin&replicaSet=care-rs&appName=${authority}`,
      `mongodb://${authority}db?authSource=other&authSource=admin`,
      `mongodb://${authority}db?authSource=admin&AUTHSOURCE=other`,
      `mongodb://${authority}db?authSource=administrator`,
      `mongodb://${authority}db?authSource=admin#ignored`,
      'not-a-uri'
    ]) {
      const errors = runChecker({ MONGO_URL: uri });
      expect(errors.some(error => error.startsWith('MONGO_URL must use'))).to.equal(true);
      expect(errors.join(' ')).not.to.include('mongo-password-1234567890abcdef');
    }
  });

  it('accepts the minimal production profile without purchased optional services', function() {
    const errors = runChecker({
      AZURE_STORAGE_CONNECTION_STRING: '',
      PRIVATE_LIBRARY_CONTAINER_NAME: '',
      PHONE_VERIFICATION_REQUIRED: 'false',
      PHONE_VERIFICATION_PROVIDER: '',
      PHONE_VERIFICATION_HASH_SECRET: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SECRET_ID: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SECRET_KEY: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SMS_SDK_APP_ID: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SMS_SIGN_NAME: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_ID: '',
      PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_PARAMETERS: ''
    });

    expect(errors).to.deep.equal([]);
  });

  it('accepts only a loopback-bound private deployment profile', function() {
    const privateValues = {
      API_DOMAIN: 'private.localhost',
      ACME_EMAIL: 'private-predeploy@localhost.invalid',
      BIND_ADDRESS: '127.0.0.1',
      HTTP_PORT: '18080',
      HTTPS_PORT: '18443',
      CADDYFILE: './Caddyfile.local',
      DEPLOYMENT_PROJECT_NAME: 'cboard-api-private',
      DEBIAN_MIRROR: 'http://mirrors.cloud.tencent.com/debian',
      DEBIAN_SECURITY_MIRROR: 'http://mirrors.cloud.tencent.com/debian-security'
    };
    const privateErrors = runChecker(privateValues, { privateMode: true });
    const publicBindErrors = runChecker(
      { ...privateValues, BIND_ADDRESS: '0.0.0.0' },
      { privateMode: true }
    );
    const untrustedMirrorErrors = runChecker(
      { ...privateValues, DEBIAN_MIRROR: 'https://mirror.invalid/debian' },
      { privateMode: true }
    );

    expect(privateErrors).to.deep.equal([]);
    expect(publicBindErrors).to.include(
      'Private deployment must bind only to 127.0.0.1.'
    );
    expect(untrustedMirrorErrors).to.include(
      'Tencent private deployment must use the official Tencent Debian mirrors.'
    );
  });

  it('rejects unsafe or ambiguous private deployment ports', function() {
    const privateValues = {
      API_DOMAIN: 'private.localhost',
      ACME_EMAIL: 'private-predeploy@localhost.invalid',
      BIND_ADDRESS: '127.0.0.1',
      HTTP_PORT: '443',
      HTTPS_PORT: '443',
      CADDYFILE: './Caddyfile.local',
      DEPLOYMENT_PROJECT_NAME: 'cboard-api-private',
      DEBIAN_MIRROR: 'http://mirrors.cloud.tencent.com/debian',
      DEBIAN_SECURITY_MIRROR: 'http://mirrors.cloud.tencent.com/debian-security'
    };
    const errors = runChecker(privateValues, { privateMode: true });

    expect(errors).to.include(
      'HTTP_PORT must be a private high port between 1024 and 65535.'
    );
    expect(errors).to.include(
      'HTTPS_PORT must be a private high port between 1024 and 65535.'
    );
    expect(errors).to.include(
      'Private HTTP_PORT and HTTPS_PORT must be different.'
    );
  });

  it('rejects a partially configured Azure private library', function() {
    const errors = runChecker({ AZURE_STORAGE_CONNECTION_STRING: '' });

    expect(errors).to.include(
      'Azure private library requires both AZURE_STORAGE_CONNECTION_STRING and PRIVATE_LIBRARY_CONTAINER_NAME.'
    );
  });

  it('rejects an invalid private container name', function() {
    const errors = runChecker({
      PRIVATE_LIBRARY_CONTAINER_NAME: 'Private--Library'
    });

    expect(
      errors.some(error =>
        error.startsWith(
          'PRIVATE_LIBRARY_CONTAINER_NAME must be 3-63 lowercase letters'
        )
      )
    ).to.equal(true);
  });

  it('requires bounded enhancement limits in production', function() {
    const disabledErrors = runChecker({
      COMMUNICATION_ENHANCEMENT_RATE_LIMIT_ENABLED: 'false'
    });
    const invalidQuotaErrors = runChecker({
      COMMUNICATION_ENHANCEMENT_MONTHLY_POINTS: '0'
    });
    const disabledTokenErrors = runChecker({
      COMMUNICATION_AI_TOKEN_QUOTA_ENABLED: 'false'
    });
    const invalidTokenErrors = runChecker({
      COMMUNICATION_AI_MONTHLY_TOKEN_QUOTA: '1000',
      COMMUNICATION_AI_IMAGE_TOKEN_RESERVATION: '2000'
    });

    expect(disabledErrors).to.include(
      'COMMUNICATION_ENHANCEMENT_RATE_LIMIT_ENABLED must be true in production.'
    );
    expect(invalidQuotaErrors).to.include(
      'COMMUNICATION_ENHANCEMENT_MONTHLY_POINTS must be an integer between 1 and 10000000.'
    );
    expect(disabledTokenErrors).to.include(
      'COMMUNICATION_AI_TOKEN_QUOTA_ENABLED must be true in production.'
    );
    expect(invalidTokenErrors).to.include(
      'COMMUNICATION_AI_IMAGE_TOKEN_RESERVATION must not exceed COMMUNICATION_AI_MONTHLY_TOKEN_QUOTA.'
    );
  });

  it('rejects missing and out-of-range global daily budgets before deployment', function() {
    const errors = runChecker({
      COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS: '10000001',
      COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA: '1.5',
      PHONE_VERIFICATION_GLOBAL_DAILY_CAP: ''
    });
    expect(errors).to.include.members([
      'COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS must be an integer between 1 and 10000000.',
      'COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA must be an integer between 1 and 1000000000.',
      'Missing required environment key: PHONE_VERIFICATION_GLOBAL_DAILY_CAP'
    ]);
  });

  it('requires complete provider settings only when phone verification is enabled', function() {
    const disabledErrors = runChecker({
      PHONE_VERIFICATION_REQUIRED: 'false',
      PHONE_VERIFICATION_PROVIDER: '',
      PHONE_VERIFICATION_HASH_SECRET: ''
    });
    const missingProviderErrors = runChecker({
      PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_ID: ''
    });
    const reusedSecretErrors = runChecker({
      PHONE_VERIFICATION_HASH_SECRET: 'session-secret-1234567890-abcdef'
    });

    expect(disabledErrors).to.deep.equal([]);
    expect(missingProviderErrors).to.include(
      'Missing required phone verification key: PHONE_VERIFICATION_TENCENTCLOUD_SMS_TEMPLATE_ID'
    );
    expect(reusedSecretErrors).to.include(
      'PHONE_VERIFICATION_HASH_SECRET must be independent from session and JWT secrets.'
    );
  });

  it('rejects placeholder credentials when an optional service is enabled', function() {
    const errors = runChecker({
      PHONE_VERIFICATION_TENCENTCLOUD_SECRET_ID: 'replace-with-secret-id'
    });

    expect(errors).to.include(
      'PHONE_VERIFICATION_TENCENTCLOUD_SECRET_ID still contains a placeholder value.'
    );
  });

  it('validates the optional Volcengine flash ASR provider', function() {
    const completeErrors = runChecker({
      COMMUNICATION_DIALECT_ASR_PROVIDER: 'volcengine',
      VOLCENGINE_ASR_API_KEY: 'server-only-app-key',
      VOLCENGINE_ASR_BASE_URL:
        'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash',
      VOLCENGINE_ASR_RESOURCE_ID: 'volc.bigasr.auc_turbo'
    });
    const missingCredentialErrors = runChecker({
      COMMUNICATION_DIALECT_ASR_PROVIDER: 'volcengine',
      VOLCENGINE_ASR_API_KEY: '',
      VOLCENGINE_ASR_APP_KEY: 'legacy-app-only'
    });
    const insecureEndpointErrors = runChecker({
      COMMUNICATION_DIALECT_ASR_PROVIDER: 'volcengine',
      VOLCENGINE_ASR_API_KEY: 'server-only-app-key',
      VOLCENGINE_ASR_BASE_URL:
        'http://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash'
    });

    expect(completeErrors).to.deep.equal([]);
    expect(missingCredentialErrors).to.include(
      'Volcengine dialect ASR requires an API key or complete legacy App-Key and Access-Key credentials.'
    );
    expect(insecureEndpointErrors).to.include(
      'VOLCENGINE_ASR_BASE_URL must use HTTPS in production.'
    );
  });
});
