import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';

// ---------------------------------------------------------------------------
// HTTP revalidation for GraphQL over GET.
//
// A read query sent as GET (see grafserv.graphqlOverGET in preset.ts) gets a
// weak ETag computed from the response body and `Cache-Control: no-cache`:
// browsers keep the response and revalidate it on every use, so a poller that
// asks the same question every minute gets a body-less 304 until the answer
// changes. Freshness is unchanged (every request still reaches the server;
// the block cache answers most of them from memory).
//
// The response is buffered until grafserv ends it (grafserv sends its status
// and headers with writeHead(), which cannot be amended after the fact), so
// this only runs for GET requests that carry a `query` parameter: GraphiQL
// pages and every POST stream through untouched. compression() wraps outside
// this middleware, so the ETag is of the uncompressed body; hence weak.
// ---------------------------------------------------------------------------

export const GRAPHQL_GET_CACHE_CONTROL = 'no-cache';

export const etagFor = (body: Buffer): string =>
	`W/"${createHash('sha1').update(body).digest('base64url')}"`;

// RFC 9110 13.1.2: If-None-Match uses the weak comparison.
const matchesIfNoneMatch = (header: string | undefined, etag: string): boolean => {
	if (!header) return false;
	if (header.trim() === '*') return true;
	const opaque = (tag: string) => tag.trim().replace(/^W\//, '');
	const wanted = opaque(etag);
	return header.split(',').some(candidate => opaque(candidate) === wanted);
};

export const graphqlGetEtagMiddleware: RequestHandler = (req, res, next) => {
	if (req.method !== 'GET' || typeof req.query.query !== 'string') return next();

	const chunks: Buffer[] = [];
	let headArgs: any[] | null = null;
	let finished = false;

	const origWriteHead = res.writeHead.bind(res) as (...args: any[]) => any;
	const origWrite = res.write.bind(res) as (...args: any[]) => boolean;
	const origEnd = res.end.bind(res) as (...args: any[]) => any;

	const collect = (chunk: any, encoding?: any) => {
		if (chunk == null || typeof chunk === 'function') return;
		chunks.push(
			Buffer.isBuffer(chunk)
				? chunk
				: Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
		);
	};

	(res as any).writeHead = (...args: any[]) => {
		headArgs = args;
		return res;
	};
	(res as any).write = (chunk: any, encoding?: any, cb?: any) => {
		collect(chunk, encoding);
		const callback = typeof encoding === 'function' ? encoding : cb;
		if (typeof callback === 'function') process.nextTick(callback);
		return true;
	};
	(res as any).end = (chunk?: any, encoding?: any, cb?: any) => {
		if (finished) return res;
		finished = true;
		if (typeof chunk === 'function') {
			cb = chunk;
			chunk = undefined;
		} else if (typeof encoding === 'function') {
			cb = encoding;
			encoding = undefined;
		}
		collect(chunk, encoding);
		// restore before sending so nothing downstream sees the wrappers
		(res as any).writeHead = origWriteHead;
		(res as any).write = origWrite;
		(res as any).end = origEnd;

		const body = Buffer.concat(chunks);
		const status = typeof headArgs?.[0] === 'number' ? headArgs[0] : res.statusCode;
		if (status !== 200) {
			if (headArgs) origWriteHead(...headArgs);
			return origEnd(body, cb);
		}

		const etag = etagFor(body);
		res.setHeader('ETag', etag);
		res.setHeader('Cache-Control', GRAPHQL_GET_CACHE_CONTROL);
		if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
			res.removeHeader('Content-Type');
			res.removeHeader('Content-Length');
			origWriteHead(304);
			return origEnd(cb);
		}
		if (headArgs) {
			// writeHead(status, [statusMessage], [headers]): drop any
			// content-length in it; the body is sent in one piece below.
			const args = [...headArgs];
			const headersIndex = typeof args[1] === 'string' ? 2 : 1;
			const headers = args[headersIndex];
			if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
				const copy: Record<string, any> = { ...headers };
				for (const name of Object.keys(copy)) {
					if (name.toLowerCase() === 'content-length' || name.toLowerCase() === 'etag' || name.toLowerCase() === 'cache-control') delete copy[name];
				}
				args[headersIndex] = copy;
			}
			origWriteHead(...args);
		}
		return origEnd(body, cb);
	};
	next();
};
