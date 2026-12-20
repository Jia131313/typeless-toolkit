const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  API_HOST,
  shouldSignApiPath,
  readAsarEntry,
  extractSignatureKeys,
  evpBytesToKey,
  aesEncryptOpenSSL,
  hmacSha1Hex,
  buildSignatureHeaders,
} = require('../lib/typeless-api-security');

// 测试专用假密钥,与真实密钥无关
const FAKE_VN = 'a'.repeat(56);
const FAKE_EU = 'b'.repeat(56);

/** 按 asar 的实际布局拼一个最小归档,用于验证读取偏移 */
function buildAsar(entries) {
  const header = { files: {} };
  const blobs = [];
  let offset = 0;
  for (const [p, content] of Object.entries(entries)) {
    const buf = Buffer.from(content, 'utf8');
    const parts = p.split('/').filter(Boolean);
    let node = header;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.files[parts[i]]) node.files[parts[i]] = { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
    blobs.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = (4 - (json.length % 4)) % 4;
  const headerBuf = Buffer.alloc(8 + json.length + pad);
  headerBuf.writeUInt32LE(4 + json.length + pad, 0);
  headerBuf.writeUInt32LE(json.length, 4);
  json.copy(headerBuf, 8);
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBuf.length, 4);
  return Buffer.concat([prefix, headerBuf, ...blobs]);
}

/** 模拟官方 2.7.0 主进程 bundle 的关键结构(池 + 索引取值 + 平台前缀) */
function fakeMainBundle(over = {}) {
  const host = over.host || API_HOST;
  const pool = [host, 'unused', over.version || '2.7.0', over.vn || FAKE_VN, over.eu || FAKE_EU, over.env || 'prod'];
  const literal = '[' + pool.map(v => `'${v}'`).join(',') + ']';
  return [
    `const pool=${literal};`,
    `const sr='${over.prefix || 'win_'}';`,
    `const Li=_0xF(0x0),ku='https://www.typeless.com',ns=_0xF(0x2),vn=_0xF(0x3),Eu=_0xF(0x4),Di=_0xF(0x5),tr=Di!=='prod';`,
    `function _0xF(i){return pool[i];}`,
  ].join('\n');
}

function fakeAsar(over) {
  return buildAsar({ '/dist/main/index.js': fakeMainBundle(over) });
}

/**
 * 模拟官方 2.8.0 的「旋转字符串池」结构:
 *   - 数组工厂返回一个池,开头有 IIFE 反复 shift/push 直到校验和命中
 *   - 解码器把 hex 索引减去偏移后取值
 *   - 密钥声明组形如 `Sn=D(0x..),Cu='<hex>',Fi=D(0x..),tr=Fi!=='prod'`
 *
 * 数字哨兵放在池尾,校验表达式访问的是池首若干项,因此必须旋转 6 轮
 * (数字项才会转到被访问的下标上),rotations > 0 能真正走到旋转逻辑。
 */
function fakeRotatedBundle(over = {}) {
  const SHIFT = 210;        // 解码器偏移,对应官方 0xd2
  const DIGITS = [1, 1, 1, 1, 1, 1, 1, 1];
  const tail = [
    API_HOST,
    'https://www.typeless.com',
    over.env || 'prod',
    over.vn || FAKE_VN,
    over.version || '2.8.0',
    over.prefix || 'win_',
  ];
  const pool = tail.concat(DIGITS);
  const TURNS = DIGITS.reduce((a, b) => a + b, 0);  // 校验和 == 旋转轮数
  // 旋转 TURNS 轮后各元素的新下标:前面的数字整体后移,取值项被推到末尾
  const afterRotate = tail.map((_, i) => i + DIGITS.length);
  const literal = '[' + pool.map(v => (typeof v === 'number' ? v : `'${v}'`)).join(',') + ']';
  // 取值索引 = 偏移 + 旋转后的下标
  const idx = k => '0x' + (SHIFT + afterRotate[k]).toString(16);
  // 校验项访问池首 DIGITS.length 项(旋转后正是那批数字),索引即偏移 + 0..n-1
  const terms = DIGITS.map((_, i) => `parseInt(D(0x${(SHIFT + i).toString(16)}))/0x1`).join('+');

  return [
    `const D=_0x9a;`,
    `(function(p,f){const a=D,b0=p();while(!![]){try{const s=${terms};if(s===f)break;else b0['push'](b0['shift']());}catch(e){b0['push'](b0['shift']());}}}(_0x1f,${TURNS}));`,
    `function _0x1f(){const t=${literal};return t;}`,
    `function _0x9a(i){const t=_0x1f();return t[i-0xd2];}`,
    `const sr='${over.prefix || 'win_'}',is=D(${idx(4)}),Sn=D(${idx(3)}),Cu='${over.eu || FAKE_EU}',Fi=D(${idx(2)}),tr=Fi!==D(${idx(2)});`,
  ].join('\n');
}

function fakeRotatedAsar(over) {
  return buildAsar({ '/dist/main/index.js': fakeRotatedBundle(over) });
}

/**
 * 模拟 Typeless 2.14.0 的声明组:仍是「位置序列」形态,但在 HMAC secret 与环境标记
 * 之间插入了普通字符串 `desktop-main`。
 *   gr=<hex>           → encrypt/decrypt 的默认口令
 *   eh=<hex>           → `时间戳+':'+eh` 参与 HMAC-SHA1
 *   th='desktop-main'  → 与本签名无关的应用标识
 * 位置对齐会取到 (AES=eh、HMAC=th),两项形态自校验只有 HMAC 会失败,
 * 必须靠使用位置的语义判定把两个角色纠正回来。
 */
function fakeRotated214Bundle(over = {}) {
  const SHIFT = 210;
  const DIGITS = [1, 1, 1, 1, 1, 1, 1, 1];
  const tail = [
    API_HOST,
    'https://www.typeless.com',
    over.env || 'prod',
    over.vn || FAKE_VN,
    over.eu || FAKE_EU,
    'desktop-main',
    over.version || '2.14.0',
    over.prefix || 'mac_',
  ];
  const pool = tail.concat(DIGITS);
  const TURNS = DIGITS.reduce((a, b) => a + b, 0);
  const afterRotate = tail.map((_, i) => i + DIGITS.length);
  const literal = '[' + pool.map(v => (typeof v === 'number' ? v : `'${v}'`)).join(',') + ']';
  const idx = k => '0x' + (SHIFT + afterRotate[k]).toString(16);
  const terms = DIGITS.map((_, i) => `parseInt(D(0x${(SHIFT + i).toString(16)}))/0x1`).join('+');
  // 两处使用点之间拉开距离,确保语义判定只看各自邻近的用法
  const filler = '/* ' + '.'.repeat(360) + ' */';
  return [
    `const D=_0x9a;`,
    `(function(p,f){const a=D,b0=p();while(!![]){try{const s=${terms};if(s===f)break;else b0['push'](b0['shift']());}catch(e){b0['push'](b0['shift']());}}}(_0x1f,${TURNS}));`,
    `function _0x1f(){const t=${literal};return t;}`,
    `function _0x9a(i){const t=_0x1f();return t[i-0xd2];}`,
    `const gr=D(${idx(3)}),eh=D(${idx(4)}),th=D(${idx(5)}),fr=D(${idx(2)}),Qa=fr!=='prod',ks=D(${idx(6)}),sr=D(${idx(7)});`,
    filler,
    `const vr=(v,k=gr)=>_0x14b9ed['encrypt'](JSON['stringify'](v),k)['toString']();`,
    filler,
    `const sign=(ts)=>ts+':'+eh;`,
  ].join('\n');
}

/**
 * 模拟 Windows 2.14.0 的真实形态:混淆变量名带 `$` 前缀(如 `$lr` / `$h`)。
 * 旧实现用 `\b` 做变量边界,`$` 是非单词字符,取值时变量名被截成 `lr` / `h`,
 * HMAC 的「时间戳+':'+密钥」用法匹配不上,语义判定因此失败。
 */
function fakeRotatedWindowsBundle(over = {}) {
  const SHIFT = 210;
  const DIGITS = [1, 1, 1, 1, 1, 1, 1, 1];
  const tail = [
    API_HOST,
    'https://www.typeless.com',
    over.env || 'prod',
    over.vn || FAKE_VN,
    over.eu || FAKE_EU,
    'desktop-main',
    over.version || '2.14.0',
    over.prefix || 'win_',
  ];
  const pool = tail.concat(DIGITS);
  const TURNS = DIGITS.reduce((a, b) => a + b, 0);
  const afterRotate = tail.map((_, i) => i + DIGITS.length);
  const literal = '[' + pool.map(v => (typeof v === 'number' ? v : `'${v}'`)).join(',') + ']';
  const idx = k => '0x' + (SHIFT + afterRotate[k]).toString(16);
  const terms = DIGITS.map((_, i) => `parseInt(D(0x${(SHIFT + i).toString(16)}))/0x1`).join('+');
  const filler = '/* ' + '.'.repeat(360) + ' */';
  return [
    `const D=_0x9a;`,
    `(function(p,f){const a=D,b0=p();while(!![]){try{const s=${terms};if(s===f)break;else b0['push'](b0['shift']());}catch(e){b0['push'](b0['shift']());}}}(_0x1f,${TURNS}));`,
    `function _0x1f(){const t=${literal};return t;}`,
    `function _0x9a(i){const t=_0x1f();return t[i-0xd2];}`,
    `const $lr=D(${idx(3)}),$h=D(${idx(4)}),$id=D(${idx(5)}),$env=D(${idx(2)}),$tag=$env!=='prod',$ks=D(${idx(6)}),$sr=D(${idx(7)});`,
    filler,
    `const $enc=($v,$k=$lr)=>_0x14b9ed['encrypt'](JSON['stringify']($v),$k)['toString']();`,
    filler,
    `const $sign=($ts)=>$ts+':'+$h;`,
  ].join('\n');
}

function fakeRotatedWindowsAsar(over) {
  return buildAsar({ '/dist/main/index.js': fakeRotatedWindowsBundle(over) });
}

function fakeRotated214Asar(over) {
  return buildAsar({ '/dist/main/index.js': fakeRotated214Bundle(over) });
}

/**
 * 模拟 Typeless 2.8.1 的真实形态:旋转池 + 声明组不再匹配 legacy/inlined,
 * 且连 `encrypt` 这类语义标记本身也收进了字符串池。此时只有先把
 * `D(0xHEX)` 展开成字面量,才可能从使用点区分 AES 口令与 HMAC secret。
 *
 * 声明组刻意做成 `...,sr=D(..),Sn='<hex>',Ou=D(..),Mi=D(..),nr=Mi!==D(..)`,
 * 与官方 2.8.1 一致地落在两种固定序列匹配之外。
 */
function fakeRotatedSemanticBundle(over = {}) {
  const SHIFT = 210;
  const DIGITS = [1, 1, 1, 1, 1, 1, 1, 1];
  // 顺序对齐官方 2.8.1 的声明组:host / 官网 / 环境 / secret / 版本 / 平台 / 语义标记
  const tail = [
    API_HOST,
    'https://www.typeless.com',
    over.env || 'prod',
    over.eu || FAKE_EU,          // HMAC secret(池内取值)
    over.version || '2.8.1',
    over.prefix || 'win_',
    'now.typeless.desktop',
    'encrypt',
  ];
  const pool = tail.concat(DIGITS);
  const TURNS = DIGITS.reduce((a, b) => a + b, 0);
  const afterRotate = tail.map((_, i) => i + DIGITS.length);
  const literal = '[' + pool.map(v => (typeof v === 'number' ? v : `'${v}'`)).join(',') + ']';
  const idx = k => '0x' + (SHIFT + afterRotate[k]).toString(16);
  const terms = DIGITS.map((_, i) => `parseInt(D(0x${(SHIFT + i).toString(16)}))/0x1`).join('+');
  return [
    `const D=_0x9a;`,
    `(function(p,f){const a=D,b0=p();while(!![]){try{const s=${terms};if(s===f)break;else b0['push'](b0['shift']());}catch(e){b0['push'](b0['shift']());}}}(_0x1f,${TURNS}));`,
    `function _0x1f(){const t=${literal};return t;}`,
    `function _0x9a(i){const t=_0x1f();return t[i-0xd2];}`,
    `const Fi=D(${idx(0)}),Ru=D(${idx(1)}),sr=D(${idx(6)}),Ht='Typeless',Sn='${over.vn || FAKE_VN}',Ou=D(${idx(3)}),Mi=D(${idx(2)}),nr=Mi!==D(${idx(2)}),is=D(${idx(4)}),ir=D(${idx(5)});`,
    // AES 侧:池里的 'encrypt' 只有在展开后才可见
    `const ji=(v,k=Sn)=>_0x14b9ed[D(${idx(7)})](JSON['stringify'](v),k)['toString']();`,
    // HMAC 侧:字面量冒号拼接密钥
    `const sign=(ts)=>ts+':'+Ou;`,
  ].join('\n');
}

function fakeRotatedSemanticAsar(over) {
  return buildAsar({ '/dist/main/index.js': fakeRotatedSemanticBundle(over) });
}

/** 模拟官方 2.8.0 主进程 bundle 的关键结构(Host 内联 + 混合字面量与解码密钥) */
function fakeMainBundle280(over = {}) {
  const pool = [
    'unused',
    'TypelessRequestSecurityMiddleware',
    over.env || 'prod',
    'now.typeless.desktop',
    over.version || '2.8.0',
    over.vn || FAKE_VN,
  ];
  const literal = '[' + pool.map(v => `'${v}'`).join(',') + ']';
  const eu = over.eu || FAKE_EU;
  return [
    `const pool=${literal};`,
    `const Di='https://api.typeless.com',Eu='https://www.typeless.com',is=_0xF(0x4),Ht='Typeless',er=_0xF(0x3),Sn=_0xF(0x5),Cu='${eu}',Fi=_0xF(0x2),tr=Fi!=='prod';`,
    `const sr='${over.prefix || 'win_'}';`,
    `function _0xF(i){return pool[i];}`,
    `function usage(){const h=ts+':'+Cu; const enc=crypto.encrypt(p,Sn);}`,
  ].join('\n');
}

function fakeAsar280(over) {
  return buildAsar({ '/dist/main/index.js': fakeMainBundle280(over) });
}

/** 用测试口令解开 X-Authorization,核对官方载荷字段 */
function decryptPayload(xAuth) {
  const raw = Buffer.from(xAuth, 'base64');
  const { key, iv } = evpBytesToKey(FAKE_VN, raw.subarray(8, 16), 32, 16);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return JSON.parse(Buffer.concat([d.update(raw.subarray(16)), d.final()]).toString('utf8'));
}

const TEST_KEYS = {
  aesPassphrase: FAKE_VN, hmacSecret: FAKE_EU,
  appVersion: '2.7.0', platformPrefix: 'win_', xEnv: 'prod',
};

test('官方域名下所有 API 路径都要签名(含刷新接口)', () => {
  // 2.8.3 起刷新接口不再豁免签名:缺签名会被服务端以 20006 拒绝
  assert.equal(shouldSignApiPath('/oauth/refresh_access_token'), true);
  assert.equal(shouldSignApiPath('/user/get_user_info'), true);
  assert.equal(shouldSignApiPath('/user/dictionary/list?size=500'), true);
  assert.equal(shouldSignApiPath(''), false);
});

test('readAsarEntry 按 header 偏移取出文件内容', () => {
  const asar = buildAsar({
    '/dist/main/index.js': 'hello main',
    '/package.json': '{"version":"2.7.0"}',
  });
  assert.equal(readAsarEntry(asar, '/dist/main/index.js').toString('utf8'), 'hello main');
  assert.equal(readAsarEntry(asar, '/package.json').toString('utf8'), '{"version":"2.7.0"}');
  assert.equal(readAsarEntry(asar, '/dist/main/missing.js'), null);
});

test('从主进程 bundle 还原签名参数', () => {
  const keys = extractSignatureKeys(fakeAsar());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.appVersion, '2.7.0');
  assert.equal(keys.platformPrefix, 'win_');
  assert.equal(keys.xEnv, 'prod');
  assert.equal(keys.offset, 0);
});

test('macOS 前缀同样可还原', () => {
  const keys = extractSignatureKeys(fakeAsar({ prefix: 'mac_' }));
  assert.equal(keys.platformPrefix, 'mac_');
  assert.equal(keys.appVersion, '2.7.0');
});

test('从 2.8.0+ 结构(Host与部分密钥内联)的主进程 bundle 还原签名参数', () => {
  const keys = extractSignatureKeys(fakeAsar280());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.appVersion, '2.8.0');
  assert.equal(keys.platformPrefix, 'win_');
  assert.equal(keys.xEnv, 'prod');
});

test('X-Env 自校验不通过时拒绝返回密钥', () => {
  assert.throws(() => extractSignatureKeys(fakeAsar({ env: 'dev' })), /校准失败/);
});

test('密钥形态不合法时拒绝返回', () => {
  assert.throws(() => extractSignatureKeys(fakeAsar({ vn: 'not-a-hex-key' })), /不合法/);
});

test('bundle 结构不符时给出明确错误', () => {
  const asar = buildAsar({ '/dist/main/index.js': 'const nothing = 1;' });
  assert.throws(() => extractSignatureKeys(asar), /定位签名参数声明/);
});

test('bundle 内缺少主进程文件时报错', () => {
  const asar = buildAsar({ '/package.json': '{}' });
  assert.throws(() => extractSignatureKeys(asar), /未找到主进程/);
});

test('EVP_BytesToKey 派生结果稳定', () => {
  const salt = Buffer.from('0001020304050607', 'hex');
  assert.equal(
    evpBytesToKey('test-passphrase-123', salt, 32, 16).key.toString('hex'),
    '7255e86ca6755070b97ccea2a9220fa077c1c3fb3e72821d5f874c670ab9fc16'
  );
});

// 固定 salt 的已知向量,该向量已用官方 crypto-js 验证可正确解密
test('AES 输出为 OpenSSL salted 格式且可由 crypto-js 还原', () => {
  const salt = Buffer.from('0001020304050607', 'hex');
  const out = aesEncryptOpenSSL('hello typeless', 'test-passphrase-123', salt);
  assert.equal(out, 'U2FsdGVkX18AAQIDBAUGBztJ9Y/p0Njqyes0giPM74k=');
  const raw = Buffer.from(out, 'base64');
  assert.equal(raw.subarray(0, 8).toString('utf8'), 'Salted__');
  assert.deepEqual(raw.subarray(8, 16), salt);
});

test('AES 口令错误时无法还原出等价明文', () => {
  const salt = Buffer.from('0001020304050607', 'hex');
  const a = aesEncryptOpenSSL('same text', 'pass-a', salt);
  const b = aesEncryptOpenSSL('same text', 'pass-b', salt);
  assert.notEqual(a, b);
});

test('HMAC-SHA1 输出十六进制摘要', () => {
  assert.equal(
    hmacSha1Hex('1758000000000:win_2.7.0:/user/get_user_info:u-1', '1758000000000:secret'),
    '2e0477933af3c1ef1ae8d4403dd8a1a377c0dde0'
  );
});

test('构造的签名头字段齐全且版本前缀正确', () => {
  const keys = TEST_KEYS;
  const h = buildSignatureHeaders({
    url: 'https://api.typeless.com/user/get_user_info',
    userId: 'u-1', keys, now: 1758000000000, randomInt: 123456,
  });
  assert.equal(h['X-App-Version'], 'win_2.7.0');
  assert.equal(h['X-Browser-Name'], 'unknown');
  assert.equal(h['X-Browser-Version'], 'unknown');
  assert.equal(h['X-Browser-Major'], 'unknown');
  assert.match(h['X-Authorization'], /^U2FsdGVkX1/);
});

test('签名串取 pathname 并丢弃 query', () => {
  // 每次加密 salt 随机,所以要比对解开的签名值而不是密文本身
  const withQuery = buildSignatureHeaders({
    url: `${API_HOST}/user/dictionary/list?size=500&offset=100`,
    userId: 'u-1', keys: TEST_KEYS, now: 1758000000000, randomInt: 1,
  });
  const noQuery = buildSignatureHeaders({
    url: `${API_HOST}/user/dictionary/list`,
    userId: 'u-1', keys: TEST_KEYS, now: 1758000000000, randomInt: 1,
  });
  assert.equal(decryptPayload(withQuery['X-Authorization']).p,
               decryptPayload(noQuery['X-Authorization']).p);
});

test('加密载荷内的 t/p 与签名串一致', () => {
  const now = 1758000000000;
  const h = buildSignatureHeaders({
    url: `${API_HOST}/user/get_user_info`,
    userId: 'u-1', keys: TEST_KEYS, now, randomInt: 654321,
  });
  const payload = decryptPayload(h['X-Authorization']);

  assert.equal(payload['X-Env'], 'prod');
  assert.equal(payload['t'], now);
  assert.equal(payload['X-Random'], '654321');
  assert.equal(payload['d'], 'UNKNOWN');
  assert.equal(
    payload['p'],
    hmacSha1Hex(`${now}:win_2.7.0:/user/get_user_info:u-1`, `${now}:${FAKE_EU}`)
  );
});

test('缺少 userId 或密钥时拒绝构造', () => {
  const keys = TEST_KEYS;
  assert.throws(() => buildSignatureHeaders({ url: API_HOST, userId: '', keys }), /userId/);
  assert.throws(() => buildSignatureHeaders({ url: API_HOST, userId: 'u', keys: null }), /密钥/);
});

// 本机装了 Typeless 时顺带验证真实包;CI 等无安装环境自动跳过
test('本机真实 app.asar 可还原出可用密钥', t => {
  const asarPath = process.env.TYPELESS_ASAR_FOR_TEST;
  if (!asarPath || !fs.existsSync(asarPath)) return t.skip('未设置 TYPELESS_ASAR_FOR_TEST');
  const keys = extractSignatureKeys(asarPath);
  assert.match(keys.aesPassphrase, /^[0-9a-f]{32,128}$/);
  assert.match(keys.hmacSecret, /^[0-9a-f]{32,128}$/);
  assert.equal(keys.xEnv, 'prod');
  assert.match(keys.platformPrefix, /^(win_|mac_|linux_)$/);
  assert.match(keys.appVersion, /^\d+\.\d+/);
});

test('2.8.0 旋转字符串池:复现旋转后取回密钥与版本号', () => {
  const keys = extractSignatureKeys(fakeRotatedAsar());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.appVersion, '2.8.0');
  assert.equal(keys.platformPrefix, 'win_');
  assert.equal(keys.xEnv, 'prod');
  assert.ok(keys.offset > 0, '应记录旋转位移');
});

test('2.8.0 旋转池的 macOS 前缀同样可还原', () => {
  const keys = extractSignatureKeys(fakeRotatedAsar({ prefix: 'mac_' }));
  assert.equal(keys.platformPrefix, 'mac_');
});

test('2.8.0 环境标识不是 prod 时拒绝返回密钥', () => {
  assert.throws(() => extractSignatureKeys(fakeRotatedAsar({ env: 'dev' })), /校准失败/);
});

test('2.8.0 密钥形态不合法时拒绝返回', () => {
  assert.throws(() => extractSignatureKeys(fakeRotatedAsar({ vn: 'not-a-hex' })), /不合法|未能定位/);
});

// 回归:Windows 2.14.0 的混淆变量名带 `$` 前缀,旧的 `\b` 边界会截掉 `$`
test('Windows 形态的 $ 前缀变量名仍能按用法区分 AES 与 HMAC', () => {
  const keys = extractSignatureKeys(fakeRotatedWindowsAsar());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.format, 'semantic-usage');
  assert.equal(keys.appVersion, '2.14.0');
  assert.equal(keys.platformPrefix, 'win_');
});

// 回归:2.14.0 在声明组中间插入 desktop-main,位置序列整体错位一位
test('2.14.0 声明组插入非密钥项时按使用位置纠正 AES/HMAC 角色', () => {
  const keys = extractSignatureKeys(fakeRotated214Asar());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.format, 'semantic-fallback');
  assert.equal(keys.appVersion, '2.14.0');
  assert.equal(keys.platformPrefix, 'mac_');
  assert.equal(keys.xEnv, 'prod');
});

// 回归:2.8.1 把字面量整体收进旋转池,语义标记必须先展开池取值才可见
test('2.8.1 旋转池 + 全池化字面量:仍能按语义区分 AES 与 HMAC 密钥', () => {
  const keys = extractSignatureKeys(fakeRotatedSemanticAsar());
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.appVersion, '2.8.1');
  assert.equal(keys.platformPrefix, 'win_');
  assert.equal(keys.xEnv, 'prod');
  assert.equal(keys.format, 'semantic-usage');
});

test('2.8.1 语义结构下环境标识不是 prod 时拒绝返回密钥', () => {
  assert.throws(
    () => extractSignatureKeys(fakeRotatedSemanticAsar({ env: 'dev' })),
    /校准失败/
  );
});

test('2.8.1 语义结构下密钥形态不合法时拒绝返回', () => {
  assert.throws(
    () => extractSignatureKeys(fakeRotatedSemanticAsar({ vn: 'not-a-hex' })),
    /不合法|未能定位|合法密钥/
  );
});

// 回归:2.8.3 的旋转池把签名声明挤到文件 30KB 之后。只扫开头会看不到密钥。
test('2.8.3 声明位于旋转池之后时仍能按语义区分密钥', () => {
  const bundle = ' '.repeat(40000) + fakeRotatedSemanticBundle();
  const keys = extractSignatureKeys(buildAsar({ '/dist/main/index.js': bundle }));
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.appVersion, '2.8.1');
  assert.equal(keys.platformPrefix, 'win_');
  assert.equal(keys.xEnv, 'prod');
  assert.equal(keys.format, 'semantic-usage');
});

test('支持直接传入 app.asar 文件路径按偏移切片读取并还原密钥', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-asar-slice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(asarPath, fakeRotatedAsar({ prefix: 'mac_' }));

  const entry = readAsarEntry(asarPath, '/dist/main/index.js');
  assert.ok(Buffer.isBuffer(entry) && entry.length > 0);
  const keys = extractSignatureKeys(asarPath);
  assert.equal(keys.aesPassphrase, FAKE_VN);
  assert.equal(keys.hmacSecret, FAKE_EU);
  assert.equal(keys.platformPrefix, 'mac_');
  assert.equal(keys.appVersion, '2.8.0');
  assert.equal(keys.xEnv, 'prod');
});

test('截断的 app.asar 在分配条目缓冲区前拒绝越界读取', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-asar-truncated-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asarPath = path.join(dir, 'app.asar');
  const declaredSize = 512 * 1024;
  const headerBuf = Buffer.from(JSON.stringify({
    files: { dist: { files: { main: { files: { 'index.js': { offset: '0', size: declaredSize } } } } } },
  }), 'utf8');
  const pad = (16 + headerBuf.length) % 4 ? (4 - ((16 + headerBuf.length) % 4)) : 0;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBuf.length + 8 + pad, 4);
  prefix.writeUInt32LE(headerBuf.length + 4 + pad, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  // 目录完整，但条目内容仅写入了 16 字节（模拟安装包未复制完整）
  fs.writeFileSync(asarPath, Buffer.concat([prefix, headerBuf, Buffer.alloc(pad), Buffer.from('partial-content!')]));

  const origAlloc = Buffer.alloc;
  let maxAlloc = 0;
  Buffer.alloc = function trackedAlloc(size, ...rest) {
    if (typeof size === 'number' && size > maxAlloc) maxAlloc = size;
    return origAlloc.call(this, size, ...rest);
  };
  try {
    assert.throws(() => readAsarEntry(asarPath, '/dist/main/index.js'), /超出实际文件范围|不完整/);
    assert.throws(() => extractSignatureKeys(asarPath), /超出实际文件范围|不完整/);
  } finally {
    Buffer.alloc = origAlloc;
  }
  assert.ok(maxAlloc < 64 * 1024, `不应为越界条目预分配大缓冲区，实际最大分配 ${maxAlloc} 字节`);
});
