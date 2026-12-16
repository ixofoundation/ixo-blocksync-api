// Run with `npm test` (node --test via tsx). No database is needed: the pg
// pool connects lazily and nothing here issues a query.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

process.env.DATABASE_URL ??= 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.BLOCK_CACHE = '0';
process.env.LOG_LEVEL = 'silent';

const express = (await import('express')).default;
const { app, mountStatic, CORS_MAX_AGE_SECONDS } = await import('./app.js');
const { graphqlGetEtagMiddleware, etagFor } = await import('./cache/http-cache.js');

// Stand-in for grafserv: answers GraphQL on exactly /graphql the way grafserv
// does (status + headers in writeHead, body in end), echoing the query so a
// test can change the body.
const fakeGrafserv: import('express').RequestHandler = (req, res, next) => {
	if (req.path !== '/graphql') return next();
	const query = req.method === 'GET' ? String(req.query.query ?? '') : String(req.body?.query ?? '');
	const payload = Buffer.from(JSON.stringify({ data: { echo: query } }));
	res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(payload.length) });
	res.end(payload);
};
app.use(fakeGrafserv);
mountStatic(app);

let server: Server;
let base: string;
before(async () => {
	server = app.listen(0);
	await new Promise(resolve => server.once('listening', resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test('a CORS preflight is cacheable for 2 hours and reflects the requested headers', async () => {
	const res = await fetch(`${base}/graphql`, {
		method: 'OPTIONS',
		headers: {
			Origin: 'https://portal.example',
			'Access-Control-Request-Method': 'POST',
			'Access-Control-Request-Headers': 'content-type',
		},
	});
	assert.equal(res.status, 204);
	assert.equal(CORS_MAX_AGE_SECONDS, 7200);
	assert.equal(res.headers.get('access-control-max-age'), '7200');
	assert.equal(res.headers.get('access-control-allow-origin'), '*');
	assert.equal(res.headers.get('access-control-allow-headers'), 'content-type');
	assert.match(res.headers.get('vary') ?? '', /Access-Control-Request-Headers/);
	assert.match(res.headers.get('access-control-allow-methods') ?? '', /GET/);
});

test('GET /graphql?query=… reaches GraphQL instead of a static-directory redirect', async () => {
	const res = await fetch(`${base}/graphql?query=${encodeURIComponent('{ a }')}`, { redirect: 'manual' });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { data: { echo: '{ a }' } });
	assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('the exported schema is still served from public/ after GraphQL', async () => {
	const res = await fetch(`${base}/graphql/schema.graphql`);
	assert.equal(res.status, 200);
});

test('a GET query gets a weak ETag and no-cache; If-None-Match answers 304 without a body', async () => {
	const url = `${base}/graphql?query=${encodeURIComponent('{ entities { id } }')}`;
	const first = await fetch(url);
	assert.equal(first.status, 200);
	const body = Buffer.from(await first.arrayBuffer());
	const etag = first.headers.get('etag');
	assert.equal(etag, etagFor(body));
	assert.equal(first.headers.get('cache-control'), 'no-cache');

	const second = await fetch(url, { headers: { 'If-None-Match': etag! } });
	assert.equal(second.status, 304);
	assert.equal((await second.arrayBuffer()).byteLength, 0);
	assert.equal(second.headers.get('etag'), etag);

	const other = await fetch(`${base}/graphql?query=${encodeURIComponent('{ claims { id } }')}`, { headers: { 'If-None-Match': etag! } });
	assert.equal(other.status, 200);
	assert.notEqual(other.headers.get('etag'), etag);
});

test('POST is untouched by the ETag layer', async () => {
	const res = await fetch(`${base}/graphql`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ query: '{ a }' }),
	});
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('etag'), null);
	assert.deepEqual(await res.json(), { data: { echo: '{ a }' } });
});

test('ETag middleware: chunked bodies, errors and non-GraphQL GETs', async () => {
	const mini = express();
	mini.get('/chunks', graphqlGetEtagMiddleware, (_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.write('{"data":');
		res.write(Buffer.from('{"x":1}'));
		res.end('}');
	});
	mini.get('/error', graphqlGetEtagMiddleware, (_req, res) => {
		res.writeHead(405, { 'content-type': 'application/json' });
		res.end('{"errors":[{"message":"Only queries may take place over non-POST requests."}]}');
	});
	mini.get('/html', graphqlGetEtagMiddleware, (_req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<html></html>');
	});
	const s = mini.listen(0);
	await new Promise(resolve => s.once('listening', resolve));
	const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	try {
		const chunked = await fetch(`${b}/chunks?query=q`);
		assert.equal(await chunked.text(), '{"data":{"x":1}}');
		assert.equal(chunked.headers.get('etag'), etagFor(Buffer.from('{"data":{"x":1}}')));

		const error = await fetch(`${b}/error?query=mutation`);
		assert.equal(error.status, 405);
		assert.equal(error.headers.get('etag'), null);
		assert.match(await error.text(), /Only queries/);

		const html = await fetch(`${b}/html`);
		assert.equal(html.headers.get('etag'), null);
		assert.equal(await html.text(), '<html></html>');
	} finally {
		s.close();
	}
});
