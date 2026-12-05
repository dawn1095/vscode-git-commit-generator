import * as assert from 'assert';
import { suite, test } from 'mocha';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyModelEnumToManifest, parseModelListResponse } from '../api';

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

suite('api.model manifest enum sync', () => {
  test('rewrites the packaged manifest enum and keeps other fields intact', () => {
    const root = path.resolve(__dirname, '../..');
    const original = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const ids = ['group/new-group', 'brand/new-model'];

    const { text, changed } = applyModelEnumToManifest(original, ids);

    assert.ok(changed);
    const rewritten = JSON.parse(text);
    assert.deepStrictEqual(
      rewritten.contributes.configuration.properties['gitCommitGenerator.api.model'].enum,
      ids
    );
    assert.strictEqual(rewritten.version, JSON.parse(original).version);
    assert.ok(
      rewritten.contributes.configuration.properties['gitCommitGenerator.api.model']
        .markdownDescription.length > 0
    );
  });

  test('reports unchanged when the enum already matches', () => {
    const root = path.resolve(__dirname, '../..');
    const original = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const manifest = JSON.parse(original);
    const ids: string[] = manifest.contributes.configuration.properties['gitCommitGenerator.api.model'].enum;

    const { text, changed } = applyModelEnumToManifest(original, ids);

    assert.ok(!changed);
    assert.strictEqual(text, original);
  });

  test('tolerates manifests without the api.model property', () => {
    const { text, changed } = applyModelEnumToManifest('{"contributes":{}}', ['a']);

    assert.ok(!changed);
    assert.strictEqual(text, '{"contributes":{}}');
  });
});
