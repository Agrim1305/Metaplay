// Express 4 ignores the promise an async handler returns, so a throw outside
// its try/catch is an unhandled rejection, which ends the process. Required
// once, in app.js before any route is added: a rejected handler now goes to
// next(err), like a synchronous throw. Same code as Express 4's own
// handle_request apart from the returned promise. Express 5 does this itself.
const Layer = require('express/lib/router/layer');

Layer.prototype.handle_request = function handleRequest(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next(); // an error handler: not for this request
  try {
    const result = fn(req, res, next);
    if (result && typeof result.catch === 'function') {
      // next(undefined) would carry on to the next route.
      result.catch((err) => next(err || new Error('Handler rejected without a reason')));
    }
  } catch (err) {
    next(err);
  }
  return undefined;
};
