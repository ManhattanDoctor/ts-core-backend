// Run from dist so the package name resolves through the published exports.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ModeApplication } from '@ts-core/backend';
import * as backend from '@ts-core/backend';

const require = createRequire(import.meta.url);
const commonjs = require('@ts-core/backend');

assert.equal(typeof ModeApplication, 'function');
for (const name of Object.keys(commonjs)) {
    assert.ok(Object.hasOwn(backend, name), name);
    assert.equal(backend[name], commonjs[name], name);
}
