import { performance } from 'node:perf_hooks';
import { enumerateRepositoryFiles } from '../packages/knowledge/src/file-scanner';
import { tokenizeForFts } from '../packages/context-engine/src/tokenizer';
import { DictionaryBroker } from '../packages/dictionary-context/src';
import {
  searchDictionaryWithRust,
  shutdownFastToolsWorker,
  tokenizeForFtsWithRust,
} from '../packages/rust-accel/src';

async function main() {
  // P1: repo scan on d:\jinggong-agent
  process.env.JG_DISABLE_RUST = '1';
  let t0 = performance.now();
  const tsScan = await enumerateRepositoryFiles(process.cwd(), { maxFiles: 3000 });
  const tsScanMs = performance.now() - t0;

  delete process.env.JG_DISABLE_RUST;
  t0 = performance.now();
  const rsScan = await enumerateRepositoryFiles(process.cwd(), { maxFiles: 3000 });
  const rsScanMs = performance.now() - t0;

  // P2: large text tokenize (~200KB mixed CJK/code) x 20
  const bigText = 'ProductOperationService SFCS_RUNCARD 过站报废补投异常检查 HTTPServer_Timeout_500 '.repeat(3000);
  t0 = performance.now();
  for (let i = 0; i < 20; i += 1) tokenizeForFts(bigText, 1200);
  const tsTokMs = performance.now() - t0;

  t0 = performance.now();
  for (let i = 0; i < 20; i += 1) await tokenizeForFtsWithRust(bigText, 1200);
  const rsTokMs = performance.now() - t0;

  // P3: large dictionary search (~1.5MB)
  const bigDict = Array.from(
    { length: 20_000 },
    (_, i) => `TBL_${i},COL_${i % 100},VARCHAR2(128),生产过站记录业务字段说明_${i}`,
  ).join('\n');
  const doc = {
    id: 'd1',
    name: 'MES',
    system: 'mes5' as const,
    kind: 'dictionary' as const,
    enabled: true,
    digest: 'x',
    content: bigDict,
    sourcePath: 'a.csv',
    importedAt: '',
  };
  const broker = new DictionaryBroker([doc as never]);

  process.env.JG_DISABLE_RUST = '1';
  t0 = performance.now();
  const tsDict = await broker.call('search_dictionary', { query: 'TBL_12345 过站', limit: 10 });
  const tsDictMs = performance.now() - t0;

  delete process.env.JG_DISABLE_RUST;
  t0 = performance.now();
  const rsDict = await searchDictionaryWithRust({
    query: 'TBL_12345 过站',
    offset: 0,
    limit: 10,
    documents: [{ id: 'd1', name: 'MES', system: 'mes5', digest: 'x', content: bigDict }],
  });
  const rsDictMs = performance.now() - t0;

  console.log(JSON.stringify({
    p1_scan: {
      tsMs: +tsScanMs.toFixed(1),
      tsFiles: tsScan.files.length,
      rustMs: +rsScanMs.toFixed(1),
      rustFiles: rsScan.files.length,
      speedup: `${(tsScanMs / rsScanMs).toFixed(2)}x`,
    },
    p2_tokenize_20x: {
      tsMs: +tsTokMs.toFixed(1),
      rustMs: +rsTokMs.toFixed(1),
      speedup: `${(tsTokMs / rsTokMs).toFixed(2)}x`,
    },
    p3_dict_search: {
      tsMs: +tsDictMs.toFixed(1),
      tsMatches: tsDict.totalMatches,
      rustMs: +rsDictMs.toFixed(1),
      rustMatches: rsDict.totalMatches,
      speedup: `${(tsDictMs / rsDictMs).toFixed(2)}x`,
    },
  }, null, 2));

  shutdownFastToolsWorker();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
