import assert from 'node:assert/strict';
import test from 'node:test';
import { parseExternalHttpUrl } from '../apps/desktop/src/main/security';

test('parseExternalHttpUrl allows http and https URLs', () => {
  assert.equal(parseExternalHttpUrl('https://www.88code.ai'), 'https://www.88code.ai/');
  assert.equal(parseExternalHttpUrl('http://example.com/path?a=1#top'), 'http://example.com/path?a=1#top');
});

test('parseExternalHttpUrl rejects non-http protocols and invalid URLs', () => {
  assert.equal(parseExternalHttpUrl('javascript:alert(1)'), null);
  assert.equal(parseExternalHttpUrl('file:///C:/Windows/System32/cmd.exe'), null);
  assert.equal(parseExternalHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(parseExternalHttpUrl('mailto:test@example.com'), null);
  assert.equal(parseExternalHttpUrl('not a url'), null);
  assert.equal(parseExternalHttpUrl(''), null);
});
