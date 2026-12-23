import assert from 'node:assert/strict';
import test from 'node:test';
import { apiPath, splitAreas } from '../scripts/repo-map.mjs';

test('API paths are compared without host, prefix and variable parts', () => {
  assert.equal(apiPath('https://x.example.com/api/v3/users/${id}/orders'), '/api/v3/users/{}/orders');
  assert.equal(apiPath('api/recommendation/details/{sku}'), '/api/recommendation/details/{}');
  assert.equal(apiPath('components/Box/Box'), null);
  assert.equal(apiPath('/api/x'), null);
});

test('areas cover every file once and keep small folders with their parent', () => {
  const files = [...Array.from({ length: 40 }, (_, i) => `src/a/f${i}.js`), ...Array.from({ length: 10 }, (_, i) => `src/b/g${i}.js`), 'src/c/one.js', 'src/main.js'];
  const areas = splitAreas(files);
  assert.deepEqual([...areas.values()].flat().sort(), files.slice().sort());
  assert.deepEqual([...areas.keys()].sort(), ['src', 'src/a', 'src/b']);
  assert.deepEqual(areas.get('src'), ['src/main.js', 'src/c/one.js']);
});
