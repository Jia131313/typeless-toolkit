const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.TYPELESS_EXE = '/path/that/does/not/exist';
const {
  currentUserFromStorage,
  locatePaywallTarget,
  paywallStatus,
  resolveManagerPort,
  resolvePaywallReplacements,
} = require('../lib/common');
const { platform: PLAT } = require('../lib/platform');

test('lets the desktop host override an unavailable configured manager port', () => {
  assert.equal(resolveManagerPort(7788, '7816'), 7816);
  assert.equal(resolveManagerPort(7788, 'not-a-port'), 7788);
  assert.equal(resolveManagerPort(7788, '70000'), 7788);
});

test('reads a sanitized current account from local Typeless storage without CDP', () => {
  assert.deepEqual(currentUserFromStorage({ userData: {
    user_id: 'user-1', email: 'user@example.com', token: 'must-not-leak', roles: [{ name: 'free' }],
  } }), {
    user_id: 'user-1',
    email: 'user@example.com',
    roles: 'free',
    source: 'local-storage',
  });
  assert.equal(currentUserFromStorage({ userData: {} }), null);
});

test('derives two equal-length replacements from current handler structure', () => {
  const source = [
    "'onImportantNotification':_0x4931cd=>{if(_0x4931cd['type']==='paywall')_n(_0x4931cd);}",
    "'onSessionInterrupt':(_0x5b741f,_0x348c9a)=>{if(_0x5b741f['type']==='paywall')_n(_0x5b741f);}",
  ].join(',');

  assert.deepEqual(resolvePaywallReplacements(source), {
    replacements: [
      ['_n(_0x4931cd)', '(0,_0x4931cd)'],
      ['_n(_0x5b741f)', '(0,_0x5b741f)'],
    ],
    alreadyPatched: false,
    detected: true,
  });
});

test('recognises dynamically detected replacements after patching', () => {
  const source = [
    "'onImportantNotification':_0x4931cd=>{if(_0x4931cd['type']==='paywall')(0,_0x4931cd);}",
    "'onSessionInterrupt':(_0x5b741f,_0x348c9a)=>{if(_0x5b741f['type']==='paywall')(0,_0x5b741f);}",
  ].join(',');

  assert.deepEqual(resolvePaywallReplacements(source), {
    replacements: [],
    alreadyPatched: true,
    detected: true,
  });
});

test('rejects handler shapes that cannot preserve byte length', () => {
  const source = [
    "'onImportantNotification':notice=>{if(notice['type']==='paywall')show(notice);}",
    "'onSessionInterrupt':(event,retry)=>{if(event['type']==='paywall')show(event);}",
  ].join(',');

  assert.throws(
    () => resolvePaywallReplacements(source),
    /无法推导两个等长替换标记/,
  );
});

test('prefers handler definitions over a message dispatcher with the same keywords', () => {
  const dispatcher = "if(payload['paywall'])this['handlers']['onSessionInterrupt'](payload);else this['handlers']['onImportantNotification'](payload);";
  const handler = [
    "'onImportantNotification':notice=>{if(notice['type']==='paywall')mn(notice);}",
    "'onSessionInterrupt':(event,retry)=>{if(event['type']==='paywall')mn(event);}",
  ].join(',');
  const header = { files: {
    'dispatcher.js': { offset: '0', size: Buffer.byteLength(dispatcher) },
    'handler.mjs': { offset: String(Buffer.byteLength(dispatcher)), size: Buffer.byteLength(handler) },
  } };

  const target = locatePaywallTarget(header, Buffer.from(dispatcher + handler), 0);
  assert.equal(target.filePath.join('/'), 'handler.mjs');
});

test('paywallStatus rejects truncated app.asar before allocating declared entry size', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-paywall-truncated-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeExe = process.platform === 'darwin'
    ? path.join(dir, 'Typeless.app', 'Contents', 'MacOS', 'Typeless')
    : path.join(dir, 'Typeless');
  fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
  fs.writeFileSync(fakeExe, 'fixture');
  const asarPath = PLAT.asarPathFor(fakeExe);
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  if (process.platform === 'darwin') {
    fs.writeFileSync(path.join(dir, 'Typeless.app', 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.typeless.toolkit</string></dict></plist>
`);
  }

  const declaredSize = 512 * 1024;
  const headerBuf = Buffer.from(JSON.stringify({
    files: { dist: { files: { renderer: { files: { 'main.mjs': { offset: '0', size: declaredSize } } } } } },
  }), 'utf8');
  const pad = (16 + headerBuf.length) % 4 ? (4 - ((16 + headerBuf.length) % 4)) : 0;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBuf.length + 8 + pad, 4);
  prefix.writeUInt32LE(headerBuf.length + 4 + pad, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  fs.writeFileSync(asarPath, Buffer.concat([prefix, headerBuf, Buffer.alloc(pad), Buffer.from('partial-renderer')]));

  const origAlloc = Buffer.alloc;
  let maxAlloc = 0;
  Buffer.alloc = function trackedAlloc(size, ...rest) {
    if (typeof size === 'number' && size > maxAlloc) maxAlloc = size;
    return origAlloc.call(this, size, ...rest);
  };
  let status;
  try {
    status = paywallStatus(fakeExe);
  } finally {
    Buffer.alloc = origAlloc;
  }
  assert.equal(status.exists, false);
  assert.match(status.error, /超出实际文件范围|不完整/);
  assert.ok(maxAlloc < 64 * 1024, `不应为越界条目预分配大缓冲区，实际最大分配 ${maxAlloc} 字节`);
});
