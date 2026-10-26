import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const {calculateTotal}=await import(pathToFileURL(path.join(process.cwd(),'src/calculator.mjs')));
assert.equal(calculateTotal([{quantity:2,price:7.5}]),15);
assert.equal(calculateTotal([{quantity:3,price:2},{quantity:2,price:4}]),14);
assert.equal(calculateTotal([]),0);
console.log('Independent arithmetic acceptance: 3 checks passed');
