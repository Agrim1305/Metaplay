// One line for a request that is about to be answered with 500: the method,
// the route's pattern (not the URL, which can carry ids and search terms) and
// the error's code and message; /* for a router's guard, which runs before a
// route is chosen. Never the body, the query string or the error
// object, whose `detail` can hold a row's values.
function logError(req, err) {
  let { message } = err;
  // Postgres quotes the rejected value in class 22 messages (invalid input
  // syntax for type date: "..."), and that value came from the request.
  if (/^22/.test(err.code)) message = message.replace(/".*"/s, '[value]');
  console.error(`[error] ${req.method} ${req.baseUrl}${req.route ? req.route.path : '/*'} ${err.code || '-'} ${message}`);
}

module.exports = { logError };
