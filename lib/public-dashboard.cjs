'use strict';
// Only existing public handlers may be composed; never fetch Vercel URLs.
const VIEWS = Object.freeze({
  live: ['health', 'aggregate'],
  home: ['health', 'aggregate', 'signals', 'history'],
  signals: ['health', 'signals'],
  results: ['health', 'aggregate', 'history'],
});
function makeDashboard(handlers) {
  return async function dashboard(req, res) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (code, body) => res.status(code).json({schema_version: 1, ...body});
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return send(405, {status: 'method_not_allowed'});
    }
    const view = req.query?.view;
    if (typeof view !== 'string' || !Object.hasOwn(VIEWS, view) ||
        Object.keys(req.query || {}).some(k => k !== 'view')) {
      return send(400, {status: 'invalid_view'});
    }
    async function part(key) {
      let result, code = 500;
      const unavailable = () => ({code: 502, body: {schema_version: 1, status: 'upstream_unavailable'}});
      const capture = {
        setHeader() {},
        status(value) { code = value; return this; },
        json(value) { result = value; return this; },
      };
      try {
        await handlers[key]({method: 'GET', query: key === 'history' ? {page: '1'} : {}}, capture);
        if (!Number.isInteger(code) || code < 200 || code > 599 ||
            !result || result.schema_version !== 1) return [key, unavailable()];
        // Never relay unrecognized fields on unsuccessful responses.
        const body = code === 200 ? result : {schema_version: 1,
          status: ['publication_disabled','stale','not_configured','history_unverified','history_rows_unverified','upstream_invalid','invalid_response','upstream_unavailable'].includes(result.status)
            ? result.status : 'upstream_unavailable'};
        return [key, {code, body}];
      } catch { return [key, unavailable()]; }
    }
    return send(200, {status: 'ok', view,
      parts: Object.fromEntries(await Promise.all(VIEWS[view].map(part)))});
  };
}
module.exports = {makeDashboard};
