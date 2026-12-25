'use strict';

const assert = require('assert').strict;
const path = require('path');
const YAML = require('yamljs');

const CONTROLLER_PATH = require.resolve('../../api/controllers/careCommerce');
const CARE_COMMERCE_HELPER_PATH = require.resolve('../../api/helpers/careCommerce');
const NATIVE_SANDBOX_HELPER_PATH = require.resolve(
  '../../api/helpers/careNativeSandbox'
);
const SWAGGER_PATH = path.join(__dirname, '../../api/swagger/swagger.yaml');

const EXPECTED_ROUTES = [
  {
    route: '/care/commerce',
    method: 'get',
    operationId: 'getCareCommerce',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/orders',
    method: 'post',
    operationId: 'createCareCommerceOrder',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/pay',
    method: 'post',
    operationId: 'payCareCommerceOrder',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/admin/orders',
    method: 'get',
    operationId: 'listCareCommerceOrders',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/admin/refund',
    method: 'post',
    operationId: 'refundCareCommerceOrder',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/native',
    method: 'post',
    operationId: 'runCareNativeCheckout',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/admin/native/refund',
    method: 'post',
    operationId: 'runCareNativeRefund',
    security: [{ Bearer: [] }]
  },
  {
    route: '/care/commerce/native/notify',
    method: 'post',
    operationId: 'receiveCareNativeNotice',
    security: []
  }
];

function createResponse() {
  return {
    statusCode: null,
    body: null,
    headers: {},
    set(name, value) {
      this.headers[String(name).toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

function loadControllerWithMocks(state) {
  const originals = new Map([
    [CONTROLLER_PATH, require.cache[CONTROLLER_PATH]],
    [CARE_COMMERCE_HELPER_PATH, require.cache[CARE_COMMERCE_HELPER_PATH]],
    [NATIVE_SANDBOX_HELPER_PATH, require.cache[NATIVE_SANDBOX_HELPER_PATH]]
  ]);

  const runtime = {
    async overview(owner, familyId) {
      state.calls.push(['overview', owner, familyId]);
      if (state.hasError) throw state.error;
      return { ok: true, op: 'overview', owner, familyId };
    },
    async create(owner, input, options) {
      state.calls.push(['create', owner, input, options]);
      if (state.hasError) throw state.error;
      return { ok: true, op: 'create', owner, input, options };
    },
    async pay(owner, orderId) {
      state.calls.push(['pay', owner, orderId]);
      if (state.hasError) throw state.error;
      return { ok: true, op: 'pay', owner, orderId };
    },
    async list() {
      state.calls.push(['list']);
      if (state.hasError) throw state.error;
      return { orders: [] };
    },
    async refund(actor, orderId, options) {
      state.calls.push(['refund', actor, orderId, options]);
      if (state.hasError) throw state.error;
      return { ok: true, op: 'refund', actor, orderId, options };
    }
  };

  const nativeSandbox = {
    async checkout(owner, orderId) {
      state.calls.push(['native.checkout', owner, orderId]);
      if (state.hasError) throw state.error;
      return { codeUrl: 'https://native-fixture.invalid/synthetic', simulation: true };
    },
    async simulate(orderId, event, owner) {
      state.calls.push(['native.simulate', orderId, event, owner]);
      if (state.hasError) throw state.error;
      return { accepted: true };
    },
    async notice(body) {
      state.calls.push(['native.notice', body]);
      if (state.hasError) throw state.error;
      return { accepted: true };
    }
  };

  require.cache[CARE_COMMERCE_HELPER_PATH] = {
    id: CARE_COMMERCE_HELPER_PATH,
    filename: CARE_COMMERCE_HELPER_PATH,
    loaded: true,
    exports: {
      createCareCommerce() {
        state.calls.push(['createCareCommerce']);
        return runtime;
      }
    }
  };

  require.cache[NATIVE_SANDBOX_HELPER_PATH] = {
    id: NATIVE_SANDBOX_HELPER_PATH,
    filename: NATIVE_SANDBOX_HELPER_PATH,
    loaded: true,
    exports: {
      commerceEnabled: () => state.commerceEnabled,
      nativeEnabled: () => state.nativeEnabled,
      createNativeSandbox(options) {
        state.calls.push(['createNativeSandbox', Boolean(options && options.commerce)]);
        return nativeSandbox;
      }
    }
  };

  delete require.cache[CONTROLLER_PATH];
  const controller = require(CONTROLLER_PATH);

  const restore = () => {
    for (const [key, entry] of originals.entries()) {
      if (entry) require.cache[key] = entry;
      else delete require.cache[key];
    }
  };

  return { controller, restore };
}

describe('careCommerce controller synthetic unit tests', () => {
  let state;
  let controller;
  let restore;

  const userReq = (overrides = {}) => ({
    user: { id: 'user-synthetic', role: 'user' },
    query: {},
    body: {},
    ...overrides
  });
  const adminReq = (overrides = {}) => ({
    user: { id: 'admin-synthetic', role: 'admin' },
    query: {},
    body: {},
    ...overrides
  });
  const validOrderId = 'order-' + 'a'.repeat(40);
  const validDigest = 'b'.repeat(64);

  beforeEach(() => {
    state = {
      commerceEnabled: true,
      nativeEnabled: true,
      hasError: false,
      error: null,
      calls: []
    };
    const loaded = loadControllerWithMocks(state);
    controller = loaded.controller;
    restore = loaded.restore;
  });

  afterEach(() => {
    restore();
  });

  it('maps 1:1 with all 8 careCommerce routes and operationIds in swagger.yaml', () => {
    const spec = YAML.load(SWAGGER_PATH);
    const actual = [];
    for (const [route, item] of Object.entries(spec.paths)) {
      if (item['x-swagger-router-controller'] !== 'careCommerce') continue;
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        if (!item[method]) continue;
        actual.push({
          route,
          method,
          operationId: item[method].operationId,
          security: item[method].security
        });
      }
    }

    assert.equal(actual.length, 8);
    assert.deepEqual(actual, EXPECTED_ROUTES);
    assert.deepEqual(
      Object.keys(controller).sort(),
      EXPECTED_ROUTES.map(entry => entry.operationId).sort()
    );
    for (const entry of EXPECTED_ROUTES) {
      assert.equal(typeof controller[entry.operationId], 'function');
    }
  });

  it('rejects unauthenticated and auth-mismatched requests on all 7 protected routes', async () => {
    const protectedOps = [
      'getCareCommerce',
      'createCareCommerceOrder',
      'payCareCommerceOrder',
      'listCareCommerceOrders',
      'refundCareCommerceOrder',
      'runCareNativeCheckout',
      'runCareNativeRefund'
    ];
    for (const op of protectedOps) {
      const anonRes = createResponse();
      await controller[op]({ query: { familyId: 'fam-1' }, body: {} }, anonRes);
      assert.equal(anonRes.statusCode, 401, op);
      assert.deepEqual(anonRes.body, { code: 'USER_ACCESS_UNAUTHORIZED' });
      assert.equal(anonRes.headers['cache-control'], 'no-store');

      const mismatchRes = createResponse();
      await controller[op](
        userReq({ auth: { id: 'other-user' }, query: { familyId: 'fam-1' } }),
        mismatchRes
      );
      assert.equal(mismatchRes.statusCode, 401, op);
      assert.deepEqual(mismatchRes.body, { code: 'USER_ACCESS_UNAUTHORIZED' });
    }
    assert.deepEqual(state.calls, []);
  });

  it('rejects non-admin callers on all 3 admin routes', async () => {
    const adminOps = [
      'listCareCommerceOrders',
      'refundCareCommerceOrder',
      'runCareNativeRefund'
    ];
    for (const op of adminOps) {
      for (const role of ['user', 'household-admin']) {
        const res = createResponse();
        await controller[op](
          {
            user: { id: 'user-synthetic', role, isAdmin: true },
            body: { orderId: validOrderId, action: 'request' }
          },
          res
        );
        assert.equal(res.statusCode, 403, `${op}:${role}`);
        assert.deepEqual(res.body, { code: 'USER_ACCESS_FORBIDDEN' });
        assert.equal(res.headers['cache-control'], 'no-store');
      }
    }
    assert.deepEqual(state.calls, []);
  });

  it('enforces commerceEnabled and nativeEnabled feature gates without touching runtime', async () => {
    state.commerceEnabled = false;
    const disabledOps = [
      ['getCareCommerce', userReq({ query: { familyId: 'fam-1' } })],
      ['createCareCommerceOrder', userReq({ body: { familyId: 'fam-1', requestId: 'req-1' } })],
      ['payCareCommerceOrder', userReq({ body: { orderId: validOrderId } })],
      ['listCareCommerceOrders', adminReq()],
      ['refundCareCommerceOrder', adminReq({ body: { orderId: validOrderId } })],
      ['runCareNativeCheckout', userReq({ body: { orderId: validOrderId, action: 'checkout' } })],
      ['runCareNativeRefund', adminReq({ body: { orderId: validOrderId, action: 'request' } })]
    ];
    for (const [op, req] of disabledOps) {
      const res = createResponse();
      await controller[op](req, res);
      assert.equal(res.statusCode, 503, op);
      assert.deepEqual(res.body, { code: 'CARE_COMMERCE_DISABLED' });
      assert.equal(res.headers['cache-control'], 'no-store');
    }
    assert.deepEqual(state.calls, []);

    state.commerceEnabled = true;
    state.nativeEnabled = false;
    for (const [op, req] of [
      ['runCareNativeCheckout', userReq({ body: { orderId: validOrderId, action: 'checkout' } })],
      ['runCareNativeRefund', adminReq({ body: { orderId: validOrderId, action: 'succeed' } })],
      [
        'receiveCareNativeNotice',
        { body: { event: 'payment', orderId: validOrderId, reference: validDigest, signature: validDigest } }
      ]
    ]) {
      const res = createResponse();
      await controller[op](req, res);
      assert.equal(res.statusCode, 503, op);
      assert.deepEqual(res.body, { code: 'CARE_NATIVE_DISABLED' });
      assert.equal(res.headers['cache-control'], 'no-store');
    }
    assert.equal(
      state.calls.some(([name]) => name !== 'createCareCommerce'),
      false
    );
  });

  it('forwards valid requests for all 8 routes with exact arguments and no-store header', async () => {
    let res = createResponse();
    await controller.getCareCommerce(userReq({ query: { familyId: 'fam-1' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(res.body, { ok: true, op: 'overview', owner: 'user-synthetic', familyId: 'fam-1' });

    res = createResponse();
    await controller.createCareCommerceOrder(
      userReq({ body: { familyId: 'fam-1', requestId: 'req-1' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.options, { native: true });

    state.nativeEnabled = false;
    res = createResponse();
    await controller.createCareCommerceOrder(
      userReq({ body: { familyId: 'fam-1', requestId: 'req-2' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.options, { native: false });
    state.nativeEnabled = true;

    res = createResponse();
    await controller.payCareCommerceOrder(userReq({ body: { orderId: validOrderId } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.op, 'pay');

    res = createResponse();
    await controller.listCareCommerceOrders(adminReq(), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { orders: [] });

    res = createResponse();
    await controller.refundCareCommerceOrder(adminReq({ body: { orderId: validOrderId } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.op, 'refund');
    assert.equal(res.body.actor, 'admin-synthetic');

    res = createResponse();
    await controller.runCareNativeCheckout(
      userReq({ body: { orderId: validOrderId, action: 'checkout' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.simulation, true);

    res = createResponse();
    await controller.runCareNativeCheckout(
      userReq({ body: { orderId: validOrderId, action: 'pay' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { accepted: true });

    res = createResponse();
    await controller.runCareNativeRefund(
      adminReq({ body: { orderId: validOrderId, action: 'request' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.options, { prepareNative: true });

    res = createResponse();
    await controller.runCareNativeRefund(
      adminReq({ body: { orderId: validOrderId, action: 'succeed' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { accepted: true });

    res = createResponse();
    await controller.receiveCareNativeNotice(
      {
        body: {
          event: 'payment',
          orderId: validOrderId,
          reference: validDigest,
          signature: validDigest
        }
      },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(res.body, { accepted: true });
    assert.ok(state.calls.some(([name, arg1, arg2]) => name === 'native.simulate' && arg1 === validOrderId && arg2 === 'payment'));
    assert.ok(state.calls.some(([name, arg1, arg2]) => name === 'native.simulate' && arg1 === validOrderId && arg2 === 'refund'));
  });

  it('rejects missing, malformed, extra-property, and invalid-action inputs without falling through', async () => {
    const cases = [
      ['getCareCommerce', userReq({ query: null }), 400, 'INVALID_FAMILY'],
      ['getCareCommerce', userReq({ query: { familyId: '' } }), 400, 'INVALID_FAMILY'],
      ['getCareCommerce', userReq({ query: { familyId: ['fam-1'] } }), 400, 'INVALID_FAMILY'],
      ['createCareCommerceOrder', userReq({ body: null }), 400, 'INVALID_COMMERCE_ORDER'],
      ['createCareCommerceOrder', userReq({ body: [] }), 400, 'INVALID_COMMERCE_ORDER'],
      ['createCareCommerceOrder', userReq({ body: new Date() }), 400, 'INVALID_COMMERCE_ORDER'],
      ['createCareCommerceOrder', userReq({ body: { familyId: 'fam-1' } }), 400, 'INVALID_COMMERCE_ORDER'],
      [
        'createCareCommerceOrder',
        userReq({ body: { familyId: 'fam-1', requestId: 'req-1', amountFen: 1 } }),
        400,
        'INVALID_COMMERCE_ORDER'
      ],
      ['payCareCommerceOrder', userReq({ body: undefined }), 400, 'INVALID_COMMERCE_ORDER'],
      ['payCareCommerceOrder', userReq({ body: { orderId: 123 } }), 400, 'INVALID_COMMERCE_ORDER'],
      [
        'payCareCommerceOrder',
        userReq({ body: { orderId: validOrderId, status: 'paid' } }),
        400,
        'INVALID_COMMERCE_ORDER'
      ],
      ['refundCareCommerceOrder', adminReq({ body: {} }), 400, 'INVALID_COMMERCE_ORDER'],
      ['runCareNativeCheckout', userReq({ body: null }), 400, 'INVALID_COMMERCE_ORDER'],
      [
        'runCareNativeCheckout',
        userReq({ body: { orderId: validOrderId, action: 'bogus' } }),
        400,
        'INVALID_NATIVE_ACTION'
      ],
      [
        'runCareNativeCheckout',
        userReq({ body: { orderId: validOrderId, action: 'request' } }),
        400,
        'INVALID_NATIVE_ACTION'
      ],
      [
        'runCareNativeCheckout',
        userReq({ body: { orderId: validOrderId, action: 'pay', extra: true } }),
        400,
        'INVALID_COMMERCE_ORDER'
      ],
      ['runCareNativeRefund', adminReq({ body: null }), 400, 'INVALID_COMMERCE_ORDER'],
      [
        'runCareNativeRefund',
        adminReq({ body: { orderId: validOrderId, action: 'pay' } }),
        400,
        'INVALID_NATIVE_ACTION'
      ],
      [
        'runCareNativeRefund',
        adminReq({ body: { orderId: validOrderId, action: 'bogus' } }),
        400,
        'INVALID_NATIVE_ACTION'
      ],
      ['receiveCareNativeNotice', { body: null }, 401, 'CARE_NATIVE_NOTICE_INVALID'],
      ['receiveCareNativeNotice', { body: [] }, 401, 'CARE_NATIVE_NOTICE_INVALID'],
      [
        'receiveCareNativeNotice',
        { body: { event: 'payment', orderId: { toString: () => validOrderId }, reference: validDigest, signature: validDigest } },
        401,
        'CARE_NATIVE_NOTICE_INVALID'
      ],
      [
        'receiveCareNativeNotice',
        {
          body: {
            event: 'payment',
            orderId: validOrderId,
            reference: validDigest,
            signature: validDigest,
            extra: 'ignored'
          }
        },
        401,
        'CARE_NATIVE_NOTICE_INVALID'
      ]
    ];

    for (const [op, req, expectedStatus, expectedCode] of cases) {
      const res = createResponse();
      await controller[op](req, res);
      assert.equal(res.statusCode, expectedStatus, `${op} -> ${JSON.stringify(req.body || req.query)}`);
      assert.deepEqual(res.body, { code: expectedCode }, op);
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    assert.equal(
      state.calls.some(([name]) => name.startsWith('native.') || ['overview', 'create', 'pay', 'refund'].includes(name)),
      false
    );
  });

  it('sanitizes error statuses and codes and never leaks sensitive details', async () => {
    const fakeUri = 'mongo' + 'db://synthetic-user:synthetic-pass@127.0.0.1/care_sandbox_1';
    const fakeKey = ['sk', 'live', 'synthetic1234567890abcdef'].join('-');
    const fakePath = 'X:' + '\\synthetic\\file.js';
    const scenarios = [
      [{ status: 409, code: 'COMMERCE_REFUND_REVIEW' }, 409, 'COMMERCE_REFUND_REVIEW'],
      [{ statusCode: 404, code: 'COMMERCE_ORDER_NOT_FOUND' }, 404, 'COMMERCE_ORDER_NOT_FOUND'],
      [{ status: 400, code: fakeUri }, 400, 'CARE_COMMERCE_UNAVAILABLE'],
      [{ status: 500, code: 'ECONNREFUSED' }, 500, 'CARE_COMMERCE_UNAVAILABLE'],
      [{ status: 500, code: fakeKey }, 500, 'CARE_COMMERCE_UNAVAILABLE'],
      [new Error('MongoNetworkError at ' + fakePath), 503, 'CARE_COMMERCE_UNAVAILABLE'],
      [{ status: 200, code: 'UNEXPECTED' }, 503, 'CARE_COMMERCE_UNAVAILABLE'],
      [{ status: 999, code: 'UNEXPECTED' }, 503, 'CARE_COMMERCE_UNAVAILABLE'],
      [null, 503, 'CARE_COMMERCE_UNAVAILABLE'],
      [undefined, 503, 'CARE_COMMERCE_UNAVAILABLE']
    ];

    for (const [err, expectedStatus, expectedCode] of scenarios) {
      state.hasError = true;
      state.error = err;
      const res = createResponse();
      await controller.payCareCommerceOrder(userReq({ body: { orderId: validOrderId } }), res);
      assert.equal(res.statusCode, expectedStatus);
      assert.deepEqual(res.body, { code: expectedCode });
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    state.hasError = true;
    state.error = { status: 500, code: 'ECONNREFUSED' };
    const noticeRes = createResponse();
    await controller.receiveCareNativeNotice(
      {
        body: {
          event: 'refund',
          orderId: validOrderId,
          reference: validDigest,
          signature: validDigest
        }
      },
      noticeRes
    );
    assert.equal(noticeRes.statusCode, 500);
    assert.deepEqual(noticeRes.body, { code: 'CARE_NATIVE_UNAVAILABLE' });
  });
});
