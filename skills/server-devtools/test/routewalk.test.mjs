// Express router walk — pure logic, tested against a fake Express 4 router structure
// shaped like the real `app._router.stack`. The connector serializes collectRoutes()
// into the target to run it against the live app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectRoutes, findRouteHandlerLoc } from '../lib/routewalk.mjs';

// mimic Express 4 internals: app._router.stack of layers; nested routers have
// .handle.stack and a .regexp that encodes their mount path.
function route(methodMap, routePath, handlerNames = ['handler']) {
  return { route: { path: routePath, methods: methodMap, stack: handlerNames.map((n) => ({ handle: { name: n }, method: Object.keys(methodMap)[0] })) } };
}
function mountedRouter(mountRegexpSource, stack) {
  return { name: 'router', regexp: { source: mountRegexpSource, fast_slash: false }, handle: { stack } };
}

const app = {
  _router: {
    stack: [
      { name: 'query' }, // middleware, no route
      { name: 'expressInit' },
      route({ get: true }, '/health'),
      route({ post: true }, '/login', ['rateLimit', 'loginHandler']),
      // mounted at /api/v2 → contains /users (GET) and /lessons (POST)
      mountedRouter('^\\/api\\/v2\\/?(?=\\/|$)', [
        route({ get: true }, '/users'),
        route({ post: true, put: true }, '/lessons', ['auth', 'createLesson']),
      ]),
    ],
  },
};

test('collectRoutes: flattens routes with method, full path, handler chain', () => {
  const routes = collectRoutes(app);
  const byPath = Object.fromEntries(routes.map((r) => [r.path, r]));

  assert.equal(byPath['/health'].methods, 'GET');
  assert.equal(byPath['/login'].methods, 'POST');
  assert.equal(byPath['/login'].handler, 'rateLimit>loginHandler');

  // nested mount path prefixed
  assert.ok(byPath['/api/v2/users'], 'nested route path: ' + JSON.stringify(routes.map((r) => r.path)));
  assert.equal(byPath['/api/v2/users'].methods, 'GET');
  assert.equal(byPath['/api/v2/lessons'].methods, 'POST,PUT');
  assert.equal(byPath['/api/v2/lessons'].handler, 'auth>createLesson');
});

test('collectRoutes: Express 5 app.router fallback', () => {
  const app5 = { router: { stack: [route({ get: true }, '/v5')] } };
  const routes = collectRoutes(app5);
  assert.equal(routes[0].path, '/v5');
});

test('collectRoutes: no router → empty', () => {
  assert.deepEqual(collectRoutes({}), []);
});

test('findRouteHandlerLoc: matches by METHOD + path, returns the LAST handler layer', () => {
  const loc = findRouteHandlerLoc(app, 'POST', '/api/v2/lessons');
  assert.ok(loc, 'located');
  assert.equal(loc.method, 'POST');
  assert.equal(loc.path, '/api/v2/lessons');
  assert.equal(loc.handlerName, 'createLesson'); // last in chain = the real handler
});

test('findRouteHandlerLoc: case-insensitive method, trailing-slash tolerant', () => {
  assert.ok(findRouteHandlerLoc(app, 'get', '/health/'));
  assert.equal(findRouteHandlerLoc(app, 'DELETE', '/health'), null); // wrong method
  assert.equal(findRouteHandlerLoc(app, 'GET', '/nope'), null);
});
