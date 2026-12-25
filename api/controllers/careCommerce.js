'use strict';

const { authenticated, requireAdmin } = require('../helpers/userAccess');
const {
  commerceEnabled,
  nativeEnabled,
  createNativeSandbox
} = require('../helpers/careNativeSandbox');
const { fail } = require('../helpers/carePolicy');
const {
  containsSensitiveDetails,
  sanitizeErrorCode
} = require('../helpers/errorSanitizer');

const CREATE_ORDER_KEYS = ['familyId', 'requestId'];
const ORDER_ID_KEYS = ['orderId'];
const NATIVE_ACTION_KEYS = ['orderId', 'action'];
const NATIVE_NOTICE_KEYS = ['event', 'orderId', 'reference', 'signature'];

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj, allowed) {
  return Object.keys(obj).every(key => allowed.includes(key));
}

function requireNonEmptyString(value, code) {
  if (typeof value !== 'string' || !value) {
    fail(400, code);
  }
  return value;
}

function safeErrorResponse(error, fallbackCode) {
  const rawStatus = Number(error && (error.status || error.statusCode));
  if (!Number.isInteger(rawStatus) || rawStatus < 400 || rawStatus >= 600) {
    return { status: 503, code: fallbackCode };
  }
  const rawCode = error && typeof error.code === 'string' ? error.code : '';
  const code = containsSensitiveDetails(rawCode)
    ? fallbackCode
    : sanitizeErrorCode(rawCode, fallbackCode);
  return { status: rawStatus, code };
}

function readOrderIdBody(req) {
  if (
    !isPlainObject(req && req.body) ||
    !hasOnlyKeys(req.body, ORDER_ID_KEYS)
  ) {
    fail(400, 'INVALID_COMMERCE_ORDER');
  }
  return requireNonEmptyString(req.body.orderId, 'INVALID_COMMERCE_ORDER');
}

function readNativeActionBody(req, allowedActions) {
  if (
    !isPlainObject(req && req.body) ||
    !hasOnlyKeys(req.body, NATIVE_ACTION_KEYS)
  ) {
    fail(400, 'INVALID_COMMERCE_ORDER');
  }
  const orderId = requireNonEmptyString(
    req.body.orderId,
    'INVALID_COMMERCE_ORDER'
  );
  const { action } = req.body;
  if (typeof action !== 'string' || !allowedActions.includes(action)) {
    fail(400, 'INVALID_NATIVE_ACTION');
  }
  return { orderId, action };
}

function handler(operation, admin = false) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const access = (admin ? requireAdmin : authenticated)(req);
    if (!access.ok) {
      return res.status(access.status).json({ code: access.body.error.code });
    }
    if (!commerceEnabled()) {
      return res.status(503).json({ code: 'CARE_COMMERCE_DISABLED' });
    }
    try {
      const runtime = require('../helpers/careCommerce').createCareCommerce();
      return res.status(200).json(await operation(runtime, access.id, req));
    } catch (error) {
      const safe = safeErrorResponse(error, 'CARE_COMMERCE_UNAVAILABLE');
      return res.status(safe.status).json({ code: safe.code });
    }
  };
}

exports.getCareCommerce = handler((runtime, owner, req) => {
  const familyId = requireNonEmptyString(
    req && req.query && req.query.familyId,
    'INVALID_FAMILY'
  );
  return runtime.overview(owner, familyId);
});

exports.createCareCommerceOrder = handler((runtime, owner, req) => {
  if (
    !isPlainObject(req && req.body) ||
    !hasOnlyKeys(req.body, CREATE_ORDER_KEYS)
  ) {
    fail(400, 'INVALID_COMMERCE_ORDER');
  }
  const familyId = requireNonEmptyString(
    req.body.familyId,
    'INVALID_COMMERCE_ORDER'
  );
  const requestId = requireNonEmptyString(
    req.body.requestId,
    'INVALID_COMMERCE_ORDER'
  );
  return runtime.create(
    owner,
    { familyId, requestId },
    { native: nativeEnabled() }
  );
});

exports.payCareCommerceOrder = handler((runtime, owner, req) => {
  const orderId = readOrderIdBody(req);
  return runtime.pay(owner, orderId);
});

exports.listCareCommerceOrders = handler(runtime => runtime.list(), true);

exports.refundCareCommerceOrder = handler((runtime, actor, req) => {
  const orderId = readOrderIdBody(req);
  return runtime.refund(actor, orderId);
}, true);

exports.runCareNativeCheckout = handler((runtime, owner, req) => {
  if (!nativeEnabled()) {
    fail(503, 'CARE_NATIVE_DISABLED');
  }
  const { orderId, action } = readNativeActionBody(req, ['checkout', 'pay']);
  const native = createNativeSandbox({ commerce: runtime });
  return action === 'checkout'
    ? native.checkout(owner, orderId)
    : native.simulate(orderId, 'payment', owner);
});

exports.runCareNativeRefund = handler((runtime, actor, req) => {
  if (!nativeEnabled()) {
    fail(503, 'CARE_NATIVE_DISABLED');
  }
  const { orderId, action } = readNativeActionBody(req, [
    'request',
    'succeed'
  ]);
  return action === 'request'
    ? runtime.refund(actor, orderId, { prepareNative: true })
    : createNativeSandbox({ commerce: runtime }).simulate(orderId, 'refund');
}, true);

exports.receiveCareNativeNotice = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!nativeEnabled()) {
      fail(503, 'CARE_NATIVE_DISABLED');
    }
    const body = req && req.body;
    if (
      !isPlainObject(body) ||
      !hasOnlyKeys(body, NATIVE_NOTICE_KEYS) ||
      typeof body.event !== 'string' ||
      typeof body.orderId !== 'string' ||
      typeof body.reference !== 'string' ||
      typeof body.signature !== 'string'
    ) {
      fail(401, 'CARE_NATIVE_NOTICE_INVALID');
    }
    return res.status(200).json(
      await createNativeSandbox().notice({
        event: body.event,
        orderId: body.orderId,
        reference: body.reference,
        signature: body.signature
      })
    );
  } catch (error) {
    const safe = safeErrorResponse(error, 'CARE_NATIVE_UNAVAILABLE');
    return res.status(safe.status).json({ code: safe.code });
  }
};
