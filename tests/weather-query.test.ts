import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');
const sessionTurnServicePath = path.join(repoRoot, 'apps', 'desktop', 'src', 'main', 'session-turn-service.ts');
const weatherQueryPath = path.join(repoRoot, 'apps', 'desktop', 'src', 'main', 'weather-query.ts');

test('天气查询不再走硬编码直通通道，统一进入正常大模型 / Runtime 链路', () => {
  assert.equal(existsSync(weatherQueryPath), false, '应已移除独立的天气直通模块 weather-query.ts');
  const source = readFileSync(sessionTurnServicePath, 'utf8');
  assert.doesNotMatch(source, /weather-query|sendWeatherTurn|parseWeatherQuery|lookupWeatherForecast/, 'session-turn-service.ts 不应再拦截天气查询');
});
