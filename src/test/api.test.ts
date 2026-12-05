import * as assert from 'assert';
import { suite, test } from 'mocha';
import { parseModelListResponse } from '../api';

suite('API gateway model list', () => {
  test('deduplicates ids and prefers display names', () => {
    const payload = {
      data: [
        { id: 'group/zcode', display_name: 'ZCode', owned_by: 'zcode', context_length: 128000 },
        { id: 'group/zcode', display_name: 'Duplicate' },
        { id: 'deepseek/deepseek-flash', magpie_label: 'DeepSeek-V4.1-Flash' }
      ]
    };

    const models = parseModelListResponse(payload);

    assert.deepStrictEqual(models.map((m) => m.id), ['group/zcode', 'deepseek/deepseek-flash']);
    assert.strictEqual(models[0].name, 'ZCode');
    assert.strictEqual(models[0].owner, 'zcode');
    assert.strictEqual(models[0].contextLength, 128000);
    assert.strictEqual(models[1].name, 'DeepSeek-V4.1-Flash');
    assert.strictEqual(models[1].contextLength, undefined);
  });

  test('rejects non-object payloads and entries without an id', () => {
    assert.deepStrictEqual(parseModelListResponse(null), []);
    assert.deepStrictEqual(parseModelListResponse({}), []);
    assert.deepStrictEqual(parseModelListResponse({ data: 'nope' }), []);
    assert.deepStrictEqual(
      parseModelListResponse({ data: [{ id: '   ' }, { name: 'x' }, null, 42] }),
      []
    );
  });

  test('falls back to max_input_tokens for the context length', () => {
    const models = parseModelListResponse({ data: [{ id: 'm', max_input_tokens: 32000 }] });

    assert.strictEqual(models[0].contextLength, 32000);
  });
});
