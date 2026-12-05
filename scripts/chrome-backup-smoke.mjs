// Native Chrome regression: web backups contain ads; only the paired PS4
// profile is clean. Exercise the real page/worker hooks, not a mock resolver.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { root, launchChrome } from './chrome-test-utils.mjs';
import { installPlayerFixture } from './player-guard-fixture.mjs';

const header = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-TWITCH-LIVE-SEQUENCE:1000\n';
const ad = header + '#EXT-X-CUE-OUT:2\n#EXTINF:2,Amazon|fixture\nad.ts\n';
const clean = header + '#EXTINF:2,live\nclean.ts\n';
let endpoint, phase = 'ps4-only';
const stats = { profiles: [], anonymous: true, cleanBackups: 0 };
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, endpoint);
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/gql') {
      stats.anonymous &&= !request.headers.cookie && !request.headers.authorization;
      let raw = ''; for await (const part of request) raw += part;
      const { playerType, platform } = JSON.parse(raw).variables;
      assert.ok(['popout', 'site', 'mobile_feed', 'mobile_web', 'embed'].includes(playerType));
      assert.ok(['web', 'ps4', 'android'].includes(platform));
      stats.profiles.push(`${playerType}/${platform}`);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({data:{streamPlaybackAccessToken:{signature:'fixture-signature',value:`${playerType}:${platform}`}}})); return;
    }
    if (url.pathname === '/api/v2/channel/hls/tester.m3u8') {
      const backup = url.searchParams.has('sig');
      const ps4 = url.searchParams.get('token') === 'site:ps4';
      if (ps4) assert.equal(url.searchParams.get('player_type'), 'site');
      const media = backup ? ps4 ? 'backup-ps4' : 'backup-dirty' : 'media';
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      response.end(`#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"\n${endpoint}/${media}.m3u8`); return;
    }
    if (['/media.m3u8','/backup-ps4.m3u8','/backup-dirty.m3u8'].includes(url.pathname)) {
      const good = url.pathname === '/media.m3u8' ? phase === 'primary-clean' : url.pathname === '/backup-ps4.m3u8' && phase === 'ps4-only';
      if (good && url.pathname === '/backup-ps4.m3u8') stats.cleanBackups++;
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl'); response.end(good ? clean : ad); return;
    }
    if (url.pathname === '/worker.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(`onmessage=async e=>{if(!e.data?.run)return;try{if(e.data.master)await fetch(e.data.master).then(r=>r.text());postMessage({text:await fetch(e.data.media).then(r=>r.text())});}catch(error){postMessage({error:error.message});}};`); return;
    }
    if (url.pathname === '/fixture.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(`(${installPlayerFixture.toString()})();window.runCase=async(mode,shared=false)=>{
        const master=location.origin+'/api/v2/channel/hls/tester.m3u8';const media=location.origin+'/media.m3u8';
        if(mode==='page'||shared)await fetch(master).then(r=>r.text());
        if(mode==='page')return {text:await fetch(media).then(r=>r.text())};
        let worker;if(mode==='blob'||mode==='module'){
          const code=mode==='module'?'import "'+location.origin+'/worker.js";':'importScripts("'+location.origin+'/worker.js");';
          const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));worker=new Worker(url,mode==='module'?{type:'module'}:undefined);URL.revokeObjectURL(url);
        }else worker=new Worker('/worker.js');
        try{return await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error('worker timeout')),7000);worker.onmessage=e=>{clearTimeout(timeout);resolve(e.data);};worker.onerror=e=>{clearTimeout(timeout);reject(Error(e.message));};worker.postMessage({run:true,master:shared?null:master,media});});}finally{worker.terminate();}
      };`); return;
    }
    response.setHeader('Content-Type','text/html');
    response.setHeader('Set-Cookie','fixture-cookie=not-for-backups; SameSite=Lax');
    response.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'self' blob:");
    response.end('<!doctype html><title>Chrome backup profile fixture</title><body><script src="/fixture.js"></script></body>');
  } catch (error) { response.writeHead(500).end('fixture rejected request'); console.error(error.message); }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
endpoint=`http://127.0.0.1:${server.address().port}`;
const source=await fs.mkdtemp(path.join(root,'.test-artifacts','chrome-backup-'));
await fs.cp(path.join(root,'chrome'),source,{recursive:true});
const manifest=JSON.parse(await fs.readFile(path.join(source,'manifest.json'),'utf8'));
manifest.host_permissions.push('http://127.0.0.1/*');
for(const script of manifest.content_scripts)script.matches.push('http://127.0.0.1/*');
await fs.writeFile(path.join(source,'manifest.json'),JSON.stringify(manifest));
for(const name of ['core.js','stream-runtime.js','background.js']) {
  const file=path.join(source,name);let code=await fs.readFile(file,'utf8');
  code=code.replaceAll('https://gql.twitch.tv/gql',endpoint+'/gql')
    .replaceAll('https://usher.ttvnw.net/api/',endpoint+'/api/')
    .replaceAll('url.hostname === "usher.ttvnw.net"','url.hostname === "127.0.0.1"')
    .replaceAll('"https://*.ttvnw.net/*.m3u8*"','"http://127.0.0.1/*.m3u8*"')
    .replace('url.protocol === "https:" && (url.hostname === "ttvnw.net" || url.hostname.endsWith(".ttvnw.net"))',`url.origin === ${JSON.stringify(endpoint)}`)
    .replace('url.protocol === "https:" && (url.hostname === "twitch.tv" || url.hostname.endsWith(".twitch.tv"))',`url.origin === ${JSON.stringify(endpoint)}`);
  await fs.writeFile(file,code);
}
let browser;
try {
  const launched=await launchChrome(source);browser=launched.browser;
  const ui=await browser.newPage();await ui.goto(`chrome-extension://${launched.extensionId}/popup.html`);
  const page=await browser.newPage();await page.goto(endpoint);await page.waitForFunction(()=>typeof runCase==='function');
  for(const [mode,shared] of [['page',false],['worker',false],['blob',false],['module',false],['blob',true]]) {
    const result=await page.evaluate((mode,shared)=>runCase(mode,shared),mode,shared);
    assert.equal(result.error,undefined);assert.match(result.text,/clean\.ts/);assert.doesNotMatch(result.text,/ad\.ts|CUE-OUT/);
  }
  assert.equal(await page.evaluate(()=>playerFixture.overlay),false);
  assert.deepEqual(stats.profiles.slice(0,2),['popout/web','site/ps4']);
  const tabId=await ui.evaluate(async endpoint=>(await chrome.tabs.query({})).find(tab=>tab.url?.startsWith(endpoint)).id,endpoint);
  let state;
  for(let i=0;i<30;i++) {state=await ui.evaluate(tabId=>chrome.runtime.sendMessage({type:'status',tabId}),tabId);if(state.status?.backups===5)break;await new Promise(r=>setTimeout(r,100));}
  assert.equal(state.status.backups,5);assert.match(state.diagnostics.backupInfo,/site-ps4: clean matching backup/);
  phase='all-dirty';
  assert.match((await page.evaluate(()=>runCase('page'))).text,/ad\.ts/);
  assert.ok(await page.evaluate(()=>playerFixture.hidden&&playerFixture.muted&&playerFixture.overlay));
  phase='primary-clean';await page.evaluate(()=>runCase('page'));
  await page.evaluate(()=>playerFixture.advance());
  await page.waitForFunction(()=>!playerFixture.hidden&&!playerFixture.overlay,{polling:100,timeout:5000});
  assert.equal(await page.evaluate(()=>playerFixture.muted),false);
  assert.equal(stats.anonymous,true);assert.equal(stats.cleanBackups,5);
  console.log('Chrome backup smoke passed: dirty web backup -> clean PS4 in page, classic/Blob/module workers and shared mappings; anonymous requests; all-dirty fallback and recovery.');
} finally {
  if(browser)await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
