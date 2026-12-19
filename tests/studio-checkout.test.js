'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const handler = require('../api/studio-checkout.js');
const { PLANS } = handler;
const { stripeKey, originFor } = handler._test;

const TEST_KEY = 'sk_test_' + 'x'.repeat(40);
const LIVE_KEY = 'sk_live_' + 'x'.repeat(40);

function mockRes() {
  const res = { headers: {}, code: null, body: null, ended: false };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}

function stripeFetch(calls, reply = { url: 'https://checkout.stripe.com/c/pay/cs_test_123' }, ok = true) {
  return async (url, opts) => {
    calls.push({ url, opts, params: new URLSearchParams(opts.body) });
    return { ok, status: ok ? 200 : 400, json: async () => reply };
  };
}

async function run(req, env, fetchImpl) {
  const res = mockRes();
  await handler({ headers: { host: 'tkempire.io' }, ...req }, res, { env, fetch: fetchImpl });
  return res;
}

test('plan prices match the Web Studio price list', () => {
  const cents = Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, v.amount]));
  assert.deepEqual(cents, {
    'rent-basic': 9900, 'rent-pro': 14900, care: 7500,
    'starter-deposit': 30000, 'starter-launch': 30000,
    'pro-deposit': 60000, 'pro-launch': 60000, 'rent-buyout': 50000,
  });
  for (const id of ['rent-basic', 'rent-pro', 'care']) assert.equal(PLANS[id].mode, 'subscription', id);
  for (const id of ['rent-basic', 'rent-pro']) assert.equal(PLANS[id].minimumMonths, 12, id);
  assert.equal(PLANS['starter-deposit'].amount * 2, 60000, 'Starter is $600, half up front');
  assert.equal(PLANS['pro-deposit'].amount * 2, 120000, 'Pro is $1,200, half up front');
});

test('test keys work; live keys are refused unless STRIPE_LIVE_ENABLED is exactly true', () => {
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: TEST_KEY }), TEST_KEY);
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: 'rk_test_' + 'y'.repeat(40) }), 'rk_test_' + 'y'.repeat(40));
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: LIVE_KEY }), null);
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: LIVE_KEY, STRIPE_LIVE_ENABLED: '1' }), null);
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: LIVE_KEY, STRIPE_LIVE_ENABLED: 'true' }), LIVE_KEY);
  assert.equal(stripeKey({ STRIPE_SECRET_KEY: 'pk_test_' + 'x'.repeat(40) }), null, 'publishable key is not a secret key');
  assert.equal(stripeKey({}), null);
});

test('fails closed with 503 and calls nothing when no usable key is set', async () => {
  const calls = [];
  for (const env of [{}, { STRIPE_SECRET_KEY: LIVE_KEY }]) {
    const res = await run({ method: 'POST', body: { plan: 'rent-basic' } }, env, stripeFetch(calls));
    assert.equal(res.code, 503);
    assert.deepEqual(res.body, { error: 'payments_not_enabled' });
  }
  assert.equal(calls.length, 0);
});

test('unknown plans and other methods are rejected before Stripe is called', async () => {
  const calls = [];
  const env = { STRIPE_SECRET_KEY: TEST_KEY };
  for (const plan of ['', 'free', '__proto__', 'constructor', 'toString']) {
    const res = await run({ method: 'POST', body: { plan } }, env, stripeFetch(calls));
    assert.equal(res.code, 400, plan);
  }
  const res = await run({ method: 'DELETE' }, env, stripeFetch(calls));
  assert.equal(res.code, 405);
  assert.equal(calls.length, 0);
});

test('a visitor cannot change the price: only the plan name is read from the request', async () => {
  const calls = [];
  const res = await run(
    { method: 'POST', body: JSON.stringify({ plan: 'rent-basic', amount: 1, unit_amount: 1, price: 'price_x' }) },
    { STRIPE_SECRET_KEY: TEST_KEY }, stripeFetch(calls));
  assert.equal(res.code, 200);
  assert.equal(res.body.url, 'https://checkout.stripe.com/c/pay/cs_test_123');
  const [call] = calls;
  assert.equal(call.url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(call.opts.headers.Authorization, 'Bearer ' + TEST_KEY);
  const p = call.params;
  assert.equal(p.get('mode'), 'subscription');
  assert.equal(p.get('line_items[0][price_data][unit_amount]'), '9900');
  assert.equal(p.get('line_items[0][price_data][currency]'), 'usd');
  assert.equal(p.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(p.get('subscription_data[metadata][minimum_months]'), '12');
  assert.match(p.get('custom_text[submit][message]'), /12-month minimum/);
  assert.equal(p.get('success_url'), 'https://tkempire.io/studio-paid.html?plan=rent-basic');
  assert.equal(p.get('cancel_url'), 'https://tkempire.io/web-studio.html?checkout=cancelled#packages');
});

test('deposits are one-time payments with a receipt', async () => {
  const calls = [];
  await run({ method: 'POST', body: { plan: 'pro-deposit' } }, { STRIPE_SECRET_KEY: TEST_KEY }, stripeFetch(calls));
  const p = calls[0].params;
  assert.equal(p.get('mode'), 'payment');
  assert.equal(p.get('line_items[0][price_data][unit_amount]'), '60000');
  assert.equal(p.get('line_items[0][price_data][recurring][interval]'), null);
  assert.equal(p.get('invoice_creation[enabled]'), 'true');
});

test('GET with a plan redirects straight to Stripe, for links sent to a client', async () => {
  const calls = [];
  const res = await run({ method: 'GET', query: { plan: 'starter-launch' } }, { STRIPE_SECRET_KEY: TEST_KEY }, stripeFetch(calls));
  assert.equal(res.code, 303);
  assert.equal(res.headers.location, 'https://checkout.stripe.com/c/pay/cs_test_123');
  assert.equal(calls[0].params.get('line_items[0][price_data][unit_amount]'), '30000');
});

test('return pages stay on tkempire.io or this project\'s previews', () => {
  const o = (host) => originFor({ headers: { host } });
  assert.equal(o('tkempire.io'), 'https://tkempire.io');
  assert.equal(o('www.tkempire.io'), 'https://www.tkempire.io');
  assert.equal(o('tkempire-git-web-studio-stripe-tk-empire-s-projects.vercel.app'),
    'https://tkempire-git-web-studio-stripe-tk-empire-s-projects.vercel.app');
  for (const bad of ['evil.com', 'tkempire.io.evil.com', 'evil-tk-empire-s-projects.vercel.app', '']) {
    assert.equal(o(bad), 'https://tkempire.io', bad);
  }
});

test('Stripe errors and odd replies become a 502, never a redirect elsewhere', async () => {
  const env = { STRIPE_SECRET_KEY: TEST_KEY };
  const failed = await run({ method: 'POST', body: { plan: 'care' } }, env, stripeFetch([], { error: {} }, false));
  assert.equal(failed.code, 502);
  const odd = await run({ method: 'GET', query: { plan: 'care' } }, env, stripeFetch([], { url: 'https://evil.com/' }));
  assert.equal(odd.code, 502);
  assert.equal(odd.headers.location, undefined);
  const thrown = await run({ method: 'POST', body: { plan: 'care' } }, env, async () => { throw new Error('down'); });
  assert.equal(thrown.code, 502);
});

test('every pay button on the Web Studio page names a real plan', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web-studio.html'), 'utf8');
  const buttons = [...html.matchAll(/data-checkout="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['rent-basic', 'rent-pro', 'starter-deposit', 'pro-deposit', 'care']);
  for (const b of buttons) assert.ok(PLANS[b], b);
  assert.match(html, /fetch\('\/api\/studio-checkout'/);
  assert.match(html, /id="payStatus"/);
  assert.match(html, /addEventListener\('pageshow'[\s\S]*?persisted[\s\S]*?disabled = false/, 'buttons re-enabled after Back from Stripe');
  const paid = fs.readFileSync(path.join(__dirname, '..', 'studio-paid.html'), 'utf8');
  assert.match(paid, /noindex/);
});

test('no Stripe secrets are committed', () => {
  for (const f of ['api/studio-checkout.js', 'web-studio.html', 'studio-paid.html']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{10,}/, f);
  }
});
