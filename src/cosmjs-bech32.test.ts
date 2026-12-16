// @cosmjs/encoding 0.37-0.39 decodes with limit Infinity by default, which
// @scure/base 2.3.0+ refuses ("expected safe integer, got Infinity"). The
// override in package.json pins the copy cosmjs uses to 2.2.0; this test
// fails if that copy moves again. Remove both when cosmjs ships its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromBech32, toBech32 } from '@cosmjs/encoding';

test('cosmjs fromBech32 decodes an ixo address without a limit', () => {
	const bytes = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
	const decoded = fromBech32(toBech32('ixo', bytes));
	assert.equal(decoded.prefix, 'ixo');
	assert.deepEqual(Array.from(decoded.data), Array.from(bytes));
});
