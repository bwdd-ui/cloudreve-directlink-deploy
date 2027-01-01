// authproxy.js — Cloudreve × WorkBuddy 云电脑发布网关桥接层
//
// 背景：WorkBuddy「发布为应用」的对外网关会做两件影响 Cloudreve 的事：
//   1. 把浏览器请求里的 Authorization 头改写成网关自己的令牌（Cloudreve 因此永远 401）；
//      并且只要请求带了 Authorization（哪怕是假的），其他自定义头的值也会被污染。
//   2. 网关自己占用了 x-cr-auth 这个头名（值会被网关覆盖），不能拿来走私令牌。
//
// 解法：
//   a. 往 Cloudreve 前端的 JS 资产里注入补丁：把页面发出的 Authorization 复制到
//      自定义头 Cloudreve-Auth，并删掉原 Authorization 头（避免被网关污染其他头）；
//   b. 本代理收到请求后，把 Cloudreve-Auth 还原成上游的 Authorization；
//   c. Cloudreve 只绑定 127.0.0.5:52100（整个 127/8 都是回环，网关扫描不到），
//      对外唯一入口就是本代理。
//
// 用法：PORT=5200,5201 node authproxy.js（支持逗号分隔多端口，同一进程监听）
'use strict';
const http = require('http');
const { spawn, execSync } = require('child_process');

const PORTS = (process.env.PORT || '5200,5201').split(',').map((n) => Number(n.trim())).filter((n) => n > 0);
const UPSTREAM = { host: '127.0.0.5', port: 52100 };

// 如果 cloudreve 没在跑，拉起来（不需要 root，工作目录见下）
try { execSync('pgrep -x cloudreve'); } catch (e) {
  const child = spawn('./cloudreve', [], {
    cwd: '/workspace/cloudreve',
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  child.unref();
}

// 注入到前端 JS / HTML 的补丁：Authorization → Cloudreve-Auth，并删除原 Authorization
const POLYFILL = `(function(){
  try{
    var of=window.fetch;
    if(of){window.fetch=function(input,init){
      try{
        init=init||{};
        var hs=new Headers(init.headers||(input&&input.headers)||undefined);
        var a=hs.get('Authorization');
        if(a&&/^bearer /i.test(a)){ hs.set('Cloudreve-Auth',a); hs.delete('Authorization'); init.headers=hs; }
        else if(input&&input.headers&&!init.headers){
          var ih=new Headers(input.headers);
          var a2=ih.get('Authorization');
          if(a2&&/^bearer /i.test(a2)){ ih.set('Cloudreve-Auth',a2); ih.delete('Authorization'); init.headers=ih; }
        }
        return of.call(this,input,init);
      }catch(e){return of.call(this,input,init);}
    };}
    var os=XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader=function(k,v){
      try{if(k&&k.toLowerCase()==='authorization'&&/^bearer /i.test(v)){ os.call(this,'Cloudreve-Auth',v); return; }}catch(e){}
      return os.call(this,k,v);
    };
  }catch(e){}
})();`;

// 已注入 JS 的内存缓存，避免重复拼接
const injectedCache = new Map();

function getHeader(h, name) {
  const v = h[name];
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

const requestHandler = (req, res) => {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  // 还原真实令牌
  const crAuth = getHeader(headers, 'cloudreve-auth');
  if (crAuth && /^bearer /i.test(crAuth)) {
    headers['authorization'] = crAuth;
  }
  delete headers['cloudreve-auth'];
  // 禁用上游压缩，方便注入
  headers['accept-encoding'] = 'identity';

  const up = http.request(
    { host: UPSTREAM.host, port: UPSTREAM.port, path: req.url, method: req.method, headers },
    (ur) => {
      const ct = getHeader(ur.headers, 'content-type') || '';
      // JS 资产：前置注入补丁
      if (req.method === 'GET' && /\/assets\/.+\.js/.test(req.url) && /javascript|ecmascript/i.test(ct)) {
        const cached = injectedCache.get(req.url);
        if (cached) {
          res.writeHead(ur.statusCode, { ...ur.headers, 'content-length': cached.length });
          res.end(cached);
          ur.resume();
          return;
        }
        const chunks = [];
        ur.on('data', (c) => chunks.push(c));
        ur.on('end', () => {
          const out = Buffer.concat([Buffer.from(POLYFILL), Buffer.from('\n;\n'), ...chunks]);
          injectedCache.set(req.url, out);
          const h2 = { ...ur.headers };
          delete h2['content-length'];
          delete h2['content-encoding'];
          h2['content-length'] = out.length;
          res.writeHead(ur.statusCode, h2);
          res.end(out);
        });
        return;
      }
      // HTML：以 <script> 形式注入（部分网关会缓存 HTML，可能不生效，但保留无害）
      if (req.method === 'GET' && ct.includes('text/html')) {
        const chunks = [];
        ur.on('data', (c) => chunks.push(c));
        ur.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8');
          if (html.includes('</head>')) {
            html = html.replace('</head>', '<script>' + POLYFILL + '</script></head>');
          }
          const out = Buffer.from(html, 'utf8');
          const h2 = { ...ur.headers };
          delete h2['content-length'];
          delete h2['content-encoding'];
          h2['content-length'] = out.length;
          res.writeHead(ur.statusCode, h2);
          res.end(out);
        });
        return;
      }
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    },
  );
  up.on('error', (e) => {
    try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('authproxy upstream error: ' + e.message); } catch (_) {}
  });
  req.pipe(up);
};

for (const p of PORTS) {
  http.createServer(requestHandler).listen(p, '0.0.0.0', () => console.log('authproxy listening on ' + p));
}
