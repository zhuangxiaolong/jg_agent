import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { taskContentHash, stableTaskJson } from '../packages/agent-orchestrator/src';
import { applyKnowledgePack, buildKnowledgePack, diffKnowledgePack, packKey, parseKnowledgePack, writeKnowledgePack } from '../packages/knowledge-pack/src';
import { assertNoPlaintextCredentials } from '../packages/knowledge/src/security';
import { LocalStore } from '../packages/storage/src';

const now = '2026-12-05T08:00:00.000Z';
const hash = 'a'.repeat(64);
function scan(text: string): boolean {
  try { assertNoPlaintextCredentials(text); return false; } catch { return true; }
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'jinggong-pack-'));
  const from = await LocalStore.open(path.join(root, 'source.db'));
  const to = await LocalStore.open(path.join(root, 'target.db'));
  for (const id of ['source-a', 'source-b']) {
    from.saveKnowledgeSource({ id, name: id, rootPath: 'D:\\client\\src', kind: 'code_index', status: 'active', trust: 'system', createdAt: now, updatedAt: now });
    from.saveKnowledgeDocuments([{ id: id + ':doc', sourceId: id, title: '过站', kind: 'code', locator: 'src/Pass.cs', updatedAt: now, contentHash: hash }]);
    from.replaceKnowledgeChunks(id + ':doc', id, undefined, [
      { id: id + ':chunk', documentId: id + ':doc', ordinal: 0, text: '过站校验', locator: 'src/Pass.cs:12', contentHash: hash, tokenTerms: ['过站'] },
    ]);
  }
  return { root, from, to, close: async () => { from.close(); to.close(); await rm(root, { force: true, recursive: true }); } };
}

test('知识包全量和选中导出可校验，本机重复导入全部跳过', async () => {
  const f = await fixture();
  try {
    const all = buildKnowledgePack(f.from, { scope: 'all' }, scan, 'test');
    assert.equal(all.manifest.counts.sources, 2);
    assert.equal(all.manifest.counts.documents, 2);
    const req = { scope: 'selected' as const, sourceIds: ['source-b'] };
    const selected = buildKnowledgePack(f.from, req, scan, 'test');
    assert.deepEqual(selected.payload.sources.map(item => item.id), ['source-b']);
    assert.equal(selected.payload.documents[0].sourceId, 'source-b');
    assert.ok(!selected.json.includes('client'));
    assert.equal(selected.manifest.payloadHash, taskContentHash(selected.payload));
    const file = path.join(f.root, '知识包.jinggongpack');
    await writeKnowledgePack(file, selected.manifest, selected.json);
    const { payload } = await parseKnowledgePack(file, scan);
    assert.equal(diffKnowledgePack(f.from, payload).duplicates.length, 3);
    assert.deepEqual(applyKnowledgePack(f.from, payload, {}), { applied: 0, skipped: 3, overwritten: 0 });
    assert.equal(applyKnowledgePack(f.to, payload, {}).applied, 3);
    assert.equal(f.to.listKnowledgeSources()[0].trust, 'user_confirmed');
    assert.equal(f.to.listKnowledgeSources()[0].imported, true);
    assert.equal(diffKnowledgePack(f.to, payload).duplicates.length, 3);
  } finally { await f.close(); }
});

test('知识包区分冲突，默认跳过，可覆盖或复制来源和下游引用', async () => {
  const f = await fixture();
  try {
    const built = buildKnowledgePack(f.from, { scope: 'selected', sourceIds: ['source-a'] }, scan, 'test');
    const { payload } = built;
    payload.chunks[0].text = '新版过站校验';
    assert.deepEqual(diffKnowledgePack(f.from, payload).conflicts.map(item => item.id), ['source-a:chunk']);
    assert.equal(applyKnowledgePack(f.from, payload, {}).applied, 0);
    const copy = applyKnowledgePack(f.from, payload, { [packKey('sources', 'source-a')]: 'copy' });
    assert.equal(copy.applied, 3);
    const copied = f.from.listKnowledgeChunks().find(chunk => chunk.text === '新版过站校验')!;
    assert.notEqual(copied.documentId, 'source-a:doc');
    assert.equal(applyKnowledgePack(f.from, payload, { [packKey('chunks', 'source-a:chunk')]: 'overwrite' }).overwritten, 1);
    assert.equal(f.from.listKnowledgeChunks({ documentId: 'source-a:doc' })[0].text, '新版过站校验');
  } finally { await f.close(); }
});

test('知识包校验损坏、高版本与敏感文本，预览不会写库', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.root, 'invalid.jinggongpack');
    const request = { scope: 'selected' as const, sourceIds: ['source-a'] };
    const built = buildKnowledgePack(f.from, request, scan, 'test');
    built.payload.chunks[0].text = 'password=sample-secret-value';
    const changed = stableTaskJson(built.payload);
    await writeKnowledgePack(file, built.manifest, changed);
    await assert.rejects(parseKnowledgePack(file, scan), /校验失败/);
    await writeKnowledgePack(file, { ...built.manifest, payloadHash: taskContentHash(built.payload) }, changed);
    const imported = await parseKnowledgePack(file, scan);
    assert.equal(imported.skippedSensitive, 1);
    assert.equal(imported.payload.chunks.length, 0);
    const futureManifest = { ...built.manifest, version: 2 } as unknown as typeof built.manifest;
    await writeKnowledgePack(file, futureManifest, built.json);
    await assert.rejects(parseKnowledgePack(file, scan), /升级应用/);
    const bytes = await readFile(file);
    await writeFile(file, bytes.subarray(0, -1));
    await assert.rejects(parseKnowledgePack(file, scan), /损坏/);
    assert.equal(f.to.listKnowledgeSources().length, 0);
    f.from.replaceKnowledgeChunks('source-a:doc', 'source-a', undefined, built.payload.chunks);
    const exported = buildKnowledgePack(f.from, request, scan, 'test');
    assert.equal(exported.manifest.skippedSensitive, 1);
  } finally { await f.close(); }
});

test('知识包导入过程中外键失败会回滚所有已写入条目', async () => {
  const f = await fixture();
  try {
    const { payload } = buildKnowledgePack(f.from, { scope: 'all' }, scan, 'test');
    payload.documents[1].sourceId = 'missing';
    assert.throws(() => applyKnowledgePack(f.to, payload, {}), /FOREIGN KEY/);
    assert.equal(f.to.listKnowledgeSources().length, 0);
    assert.equal(f.to.listKnowledgeDocuments().length, 0);
  } finally { await f.close(); }
});
