'use strict';

// Web Studio checkout. Creates a Stripe Checkout Session for one fixed plan
// and sends the visitor to Stripe's hosted payment page.
//
// - Prices live here, not in the browser, so a visitor can't change them.
// - No Stripe products or prices need to exist in the dashboard: each session
//   carries its own price_data.
// - Test mode only. A live key is refused unless STRIPE_LIVE_ENABLED is
//   exactly 'true', which Colby sets himself when he approves going live.
// - Fails closed: with no usable key it answers 503 and the page falls back
//   to the free-sample form.
//
// POST /api/studio-checkout  {"plan":"rent-basic"}  -> {"url":"https://checkout.stripe.com/..."}
// GET  /api/studio-checkout?plan=pro-launch          -> 303 to Stripe (for links sent to a client)

const RENT_TERMS = '12-month minimum, then month to month. Cancel after 12 months by emailing architect@tkempire.io.';

const PLANS = Object.freeze({
  'rent-basic': {
    mode: 'subscription', amount: 9900, minimumMonths: 12,
    name: 'Web Studio Rent-a-Site Basic',
    description: 'One-page site, hosting and edits included. $99 a month, 12-month minimum.',
  },
  'rent-pro': {
    mode: 'subscription', amount: 14900, minimumMonths: 12,
    name: 'Web Studio Rent-a-Site Pro',
    description: 'Up to 5 pages and booking, hosting and edits included. $149 a month, 12-month minimum.',
  },
  'care': {
    mode: 'subscription', amount: 7500,
    name: 'Web Studio Care Plan',
    description: 'For sites you bought: hosting, uptime checks, small edits, monthly report. $75 a month.',
  },
  'starter-deposit': {
    mode: 'payment', amount: 30000,
    name: 'Web Studio Starter site: first half',
    description: '50% to start. The other $300 is due at launch.',
  },
  'starter-launch': {
    mode: 'payment', amount: 30000,
    name: 'Web Studio Starter site: second half',
    description: 'The remaining 50%, due at launch.',
  },
  'pro-deposit': {
    mode: 'payment', amount: 60000,
    name: 'Web Studio Pro site: first half',
    description: '50% to start. The other $600 is due at launch.',
  },
  'pro-launch': {
    mode: 'payment', amount: 60000,
    name: 'Web Studio Pro site: second half',
    description: 'The remaining 50%, due at launch.',
  },
  'rent-buyout': {
    mode: 'payment', amount: 50000,
    name: 'Web Studio Rent-a-Site buyout',
    description: 'Own your rented site after the 12-month minimum.',
  },
});

const PRODUCTION_ORIGIN = 'https://tkempire.io';
const ALLOWED_HOST = /^(?:(?:www\.)?tkempire\.io|tkempire-[a-z0-9-]+-tk-empire-s-projects\.vercel\.app)$/;

function stripeKey(env) {
  const key = env.STRIPE_SECRET_KEY;
  if (typeof key !== 'string' || key.length < 20 || key.length > 300 || /\s/.test(key)) return null;
  if (/^(?:sk|rk)_test_/.test(key)) return key;
  if (/^(?:sk|rk)_live_/.test(key) && env.STRIPE_LIVE_ENABLED === 'true') return key;
  return null;
}

// Success and cancel pages go back to the site the visitor came from, but only
// to tkempire.io or this project's own Vercel previews.
function originFor(req) {
  const raw = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').toLowerCase();
  const host = raw.split(',')[0].trim();
  return ALLOWED_HOST.test(host) ? 'https://' + host : PRODUCTION_ORIGIN;
}

function sessionParams(planId, plan, origin) {
  const p = new URLSearchParams();
  p.set('mode', plan.mode);
  p.set('line_items[0][quantity]', '1');
  p.set('line_items[0][price_data][currency]', 'usd');
  p.set('line_items[0][price_data][unit_amount]', String(plan.amount));
  p.set('line_items[0][price_data][product_data][name]', plan.name);
  p.set('line_items[0][price_data][product_data][description]', plan.description);
  if (plan.mode === 'subscription') {
    p.set('line_items[0][price_data][recurring][interval]', 'month');
    p.set('subscription_data[metadata][plan]', planId);
    p.set('subscription_data[metadata][business]', 'web-studio');
    if (plan.minimumMonths) {
      p.set('subscription_data[metadata][minimum_months]', String(plan.minimumMonths));
      p.set('custom_text[submit][message]', RENT_TERMS);
    }
  } else {
    p.set('customer_creation', 'always');
    p.set('invoice_creation[enabled]', 'true');
    p.set('payment_intent_data[metadata][plan]', planId);
  }
  p.set('billing_address_collection', 'auto');
  p.set('phone_number_collection[enabled]', 'true');
  p.set('metadata[plan]', planId);
  p.set('metadata[business]', 'web-studio');
  p.set('success_url', origin + '/studio-paid.html?plan=' + encodeURIComponent(planId));
  p.set('cancel_url', origin + '/web-studio.html?checkout=cancelled#packages');
  return p;
}

function send(res, code, body) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(code).json(body);
}

function readPlan(req) {
  if (req.method === 'GET') return String(req.query?.plan || '');
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  return String(body?.plan || '');
}

async function handler(req, res, deps = {}) {
  const env = deps.env || process.env;
  const doFetch = deps.fetch || fetch;

  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST');
    return send(res, 405, { error: 'method_not_allowed' });
  }
  const planId = readPlan(req);
  if (!Object.prototype.hasOwnProperty.call(PLANS, planId)) {
    return send(res, 400, { error: 'unknown_plan' });
  }
  const key = stripeKey(env);
  if (!key) return send(res, 503, { error: 'payments_not_enabled' });

  let session;
  try {
    const response = await doFetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: sessionParams(planId, PLANS[planId], originFor(req)).toString(),
      signal: AbortSignal.timeout(8000),
    });
    session = await response.json().catch(() => null);
    if (!response.ok) throw new Error('stripe_' + response.status);
  } catch (err) {
    console.error('studio-checkout failed', planId, err && err.message);
    return send(res, 502, { error: 'checkout_unavailable' });
  }

  const url = typeof session?.url === 'string' ? session.url : '';
  if (!url.startsWith('https://checkout.stripe.com/')) {
    return send(res, 502, { error: 'checkout_unavailable' });
  }
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Location', url);
    return res.status(303).end();
  }
  return send(res, 200, { url });
}

module.exports = handler;
module.exports.PLANS = PLANS;
module.exports._test = { stripeKey, originFor, sessionParams };
