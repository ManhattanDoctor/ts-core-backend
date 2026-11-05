const { test } = require('node:test');
const assert = require('node:assert/strict');
const { TypeormUtil } = require('../dist/cjs/database/typeorm/TypeormUtil');
const { FilterableConditionType: Type } = require('@ts-core/common');

for (const condition of [Type.INCLUDES_ALL, Type.INCLUDES_ONE_OF]) {
  test(`${condition}: native arrays keep bound parameters without a guessed cast`, () => {
    for (const value of [['chat'], [1], [1.5], [true]]) {
      const result = TypeormUtil.toCondition('sample.value', ':tags', 'tags', {condition, value});
      assert.equal(result.where, `sample.value ${condition === Type.INCLUDES_ALL ? '@>' : '&&'} :tags`);
      assert.deepEqual(result.parameters, {tags: value});
    }
    assert.equal(TypeormUtil.toCondition('sample.value', ':tags', 'tags', {condition, value: []}), null);
  });
}
test('JSON filters preserve explicit casts and serialization', () => {
  const all = TypeormUtil.toCondition('sample.value', ':tags', 'tags', {condition: Type.INCLUDES_ALL, path:'tags', value:['chat']});
  assert.equal(all.where, 'sample.value @> :tags::jsonb');
  assert.deepEqual(all.parameters, {tags: '["chat"]'});
  const any = TypeormUtil.toCondition('sample.value', ':tags', 'tags', {condition: Type.INCLUDES_ONE_OF, path:'tags', value:[2]});
  assert.match(any.where, /jsonb_array_elements_text/);
  assert.match(any.where, /&& :tags::numeric\[\]/);
  const objects = TypeormUtil.toCondition('sample.value', ':tags', 'tags', {condition: Type.INCLUDES_ONE_OF, value:[{id:1}]});
  assert.match(objects.where, /EXISTS/);
  assert.equal(objects.parameters.tags, '[{"id":1}]');
});
test('generated conditions work in PostgreSQL for native arrays and JSON', {skip: !process.env.TYPEORM_TEST_PG_CONFIG}, async () => {
  const { Client } = require('pg');
  const config = JSON.parse(process.env.TYPEORM_TEST_PG_CONFIG);
  assert.ok(['127.0.0.1','localhost'].includes(config.host), 'Use a local test database');
  const client = new Client(config);
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    for (const [type, source, match, miss] of [
      ['varchar', ['chat', 'agent'], ['chat'], ['missing']],
      ['text', ['chat', 'agent'], ['chat'], ['missing']],
      ['integer', [1, 2], [2], [3]],
      ['numeric', [1.5, 2.5], [2.5], [3]],
      ['boolean', [true], [true], [false]],
      ['uuid', ['00000000-0000-0000-0000-000000000001'], ['00000000-0000-0000-0000-000000000001'], ['00000000-0000-0000-0000-000000000002']],
    ]) {
      for (const condition of [Type.INCLUDES_ALL, Type.INCLUDES_ONE_OF]) {
        for (const [value, expected] of [[match,true],[miss,false]]) {
          const result = TypeormUtil.toCondition(`$1::${type}[]`, '$2', 'tags', {condition, value});
          const response = await client.query(`SELECT ${result.where} AS matched`, [source, result.parameters.tags]);
          assert.equal(response.rows[0].matched, expected, `${type} ${condition}`);
        }
      }
    }
    const result = TypeormUtil.toCondition('$1::jsonb', '$2', 'tags', {condition:Type.INCLUDES_ALL,path:'tags',value:['chat']});
    assert.equal((await client.query(`SELECT ${result.where} AS matched`, ['["chat","agent"]',result.parameters.tags])).rows[0].matched,true);
    await client.query('ROLLBACK');
  } finally { await client.end(); }
});
