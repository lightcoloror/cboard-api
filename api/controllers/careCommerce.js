'use strict';

const { authenticated, requireAdmin } = require('../helpers/userAccess');
const { commerceEnabled, nativeEnabled, createNativeSandbox } = require('../helpers/careNativeSandbox');
const { fail } = require('../helpers/carePolicy');

function handler(operation, admin = false) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const access = (admin ? requireAdmin : authenticated)(req);
    if (!access.ok) return res.status(access.status).json({ code: access.body.error.code });
    if (!commerceEnabled()) return res.status(503).json({ code: 'CARE_COMMERCE_DISABLED' });
    try {
      const runtime = require('../helpers/careCommerce').createCareCommerce();
      return res.status(200).json(await operation(runtime, access.id, req));
    } catch (error) {
      return res.status(error.status || 503).json({ code: error.status ? error.code : 'CARE_COMMERCE_UNAVAILABLE' });
    }
  };
}

exports.getCareCommerce = handler((runtime, owner, req) => runtime.overview(owner, req.query.familyId));
exports.createCareCommerceOrder = handler((runtime, owner, req) => runtime.create(owner, req.body, { native: nativeEnabled() }));
exports.payCareCommerceOrder = handler((runtime, owner, req) => runtime.pay(owner, req.body.orderId));
exports.listCareCommerceOrders = handler(runtime => runtime.list(), true);
exports.refundCareCommerceOrder = handler((runtime, actor, req) => runtime.refund(actor, req.body.orderId), true);
exports.runCareNativeCheckout = handler((runtime, owner, { body: { orderId, action } }) => {
  const native = createNativeSandbox({ commerce: runtime });
  return action === 'checkout' ? native.checkout(owner, orderId) : native.simulate(orderId, 'payment', owner);
});
exports.runCareNativeRefund = handler((runtime, actor, { body: { orderId, action } }) => {
  if (!nativeEnabled()) fail(503, 'CARE_NATIVE_DISABLED');
  return action === 'request' ? runtime.refund(actor, orderId, { prepareNative: true })
    : createNativeSandbox({ commerce: runtime }).simulate(orderId, 'refund');
}, true);
exports.receiveCareNativeNotice = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!nativeEnabled()) fail(503, 'CARE_NATIVE_DISABLED');
    return res.status(200).json(await createNativeSandbox().notice(req.body));
  } catch (error) {
    return res.status(error.status || 503).json({ code: error.status ? error.code : 'CARE_NATIVE_UNAVAILABLE' });
  }
};
