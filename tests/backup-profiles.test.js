import test from 'node:test';
import assert from 'node:assert/strict';
import '../firefox/core.js';

const P = globalThis.StreamFilterCore;
const target = { resolution: '1920x1080', frameRate: 60, codecs: 'avc1.64002A,mp4a.40.2' };
const header = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-TWITCH-LIVE-SEQUENCE:1000\n';
const clean = header + '#EXTINF:2,live\nclean.ts';
const ad = header + '#EXT-X-CUE-OUT:2\n#EXTINF:2,Amazon|fixture\nad.ts';
const master = suffix => `#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\nhttps://test.ttvnw.net/${suffix}.m3u8`;
const token = value => new Response(JSON.stringify({ data: { streamPlaybackAccessToken: { signature: 'fixture-signature', value } } }));

test('new backup profiles keep the token platform and usher player type paired', async () => {
  const calls = [];
  const resolver = new P.BackupResolver(async (url, init) => {
    calls.push({ url, init });
    return url.includes('gql.twitch.tv') ? token('fixture-token') : new Response(master('video'));
  });
  const signal = new AbortController().signal;
  await resolver.master('tester', 'site-ps4', signal, 2);
  await resolver.master('tester', 'site', signal, 2);
  const tokens = calls.filter(call => call.url.includes('gql.twitch.tv'));
  assert.deepEqual(tokens.map(call => JSON.parse(call.init.body).variables.platform), ['ps4', 'web']);
  assert.ok(tokens.every(call => JSON.parse(call.init.body).variables.playerType === 'site'));
  assert.ok(tokens.every(call => call.init.credentials === 'omit' && !call.init.headers.Authorization));
  assert.match(JSON.parse(tokens[0].init.body).query, /platform: \$platform/);
  const urls = calls.filter(call => call.url.includes('usher.ttvnw.net')).map(call => new URL(call.url));
  assert.ok(urls.every(url => url.searchParams.get('player_type') === 'site'));
  assert.equal(urls.length, 2, 'PS4 and web site tokens must not share a cached master');
  assert.equal(JSON.parse(P.playbackTokenRequest('tester', 'mobile-feed-android').init.body).variables.platform, 'android');
  assert.throws(() => P.playbackTokenRequest('tester', 'site-other-platform'));
});

test('an ad-bearing old backup falls through to clean full-quality PS4 video and prefers it on the next refresh', async () => {
  const requested = [];
  const resolver = new P.BackupResolver(async (url, init) => {
    if (url.includes('gql.twitch.tv')) {
      const { playerType, platform } = JSON.parse(init.body).variables;
      const id = `${playerType}-${platform}`;
      requested.push(id);
      return token(id);
    }
    if (url.includes('usher.ttvnw.net')) return new Response(master(new URL(url).searchParams.get('token')));
    return new Response(url.includes('/site-ps4.m3u8') ? clean : ad);
  });
  const signal = new AbortController().signal;
  let diagnostics;
  const first = await resolver.resolve('tester', target, ad, signal, 2, value => { diagnostics = value; });
  assert.equal(first.playerType, 'site-ps4');
  assert.doesNotMatch(first.content, /ad\.ts|CUE-OUT/);
  assert.deepEqual(requested, ['popout-web', 'site-ps4']);
  assert.match(diagnostics, /popout: backup also contains ads.*site-ps4: clean matching backup/);
  const second = await resolver.resolve('tester', target, ad, signal, 2, value => { diagnostics = value; });
  assert.equal(second.playerType, 'site-ps4');
  assert.doesNotMatch(diagnostics, /popout:/, 'a successful profile should avoid reprobing dirty sessions on every refresh');
  assert.equal(requested.length, 2, 'the successful master should be reused');
  resolver.clear();
  assert.equal(resolver.preferred.size, 0);
});

test('dirty backup sessions are retried with fresh tokens after a short cooldown rather than pinned for 90 seconds', async () => {
  let now = 0;
  let popoutTokens = 0;
  const resolver = new P.BackupResolver(async (url, init) => {
    if (url.includes('gql.twitch.tv')) {
      if (JSON.parse(init.body).variables.playerType !== 'popout') return new Response('', { status: 503 });
      return token(++popoutTokens === 1 ? 'dirty-session' : 'fresh-session');
    }
    if (url.includes('usher.ttvnw.net')) return new Response(master(new URL(url).searchParams.get('token')));
    return new Response(url.includes('fresh-session') ? clean : ad);
  }, () => now);
  const signal = new AbortController().signal;
  assert.equal(await resolver.resolve('tester', target, ad, signal), null);
  assert.equal(await resolver.resolve('tester', target, ad, signal), null);
  assert.equal(popoutTokens, 1, 'dirty sessions need a cooldown, not one token per refresh');
  now += 5001;
  assert.equal((await resolver.resolve('tester', target, ad, signal)).playerType, 'popout');
  assert.equal(popoutTokens, 2, 'a new session should be tried before the old 90-second cache expires');
});

test('new backup profiles still reject mismatched formats, encrypted streams and expired search deadlines', async () => {
  let calls = 0;
  const resolver = new P.BackupResolver(async (url) => {
    calls++;
    if (url.includes('gql.twitch.tv')) return token('fixture-token');
    if (url.includes('usher.ttvnw.net')) return new Response(master('video').replace('1920x1080', '1280x720'));
    assert.fail('an incompatible rendition must not be fetched');
  });
  const controller = new AbortController();
  assert.equal(await resolver.resolve('tester', target, ad, controller.signal), null);
  controller.abort('backup-timeout');
  const before = calls;
  assert.equal(await resolver.resolve('tester', target, ad, controller.signal), null);
  assert.equal(calls, before);
  assert.equal(P.compatibleTimeline(ad, clean + '\n#EXT-X-KEY:METHOD=AES-128,URI="secret"'), false);
});
