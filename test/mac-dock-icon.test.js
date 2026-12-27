'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

process.env.TYPELESS_MANAGER_PORT = '17889';
const I18N = require('../lib/i18n');
const { isMacArm64DockSupported } = require('../manager');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function httpJson(port, method, route, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method,
      headers: payload === null ? {} : {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 3000,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ statusCode: res.statusCode, json: JSON.parse(text) });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout: ${method} ${route}`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForReady(port, child, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`manager.js exited early with code ${child.exitCode}`);
    try {
      const res = await httpJson(port, 'GET', '/api/ready');
      if (res.statusCode === 200) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('manager.js did not become ready in time');
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.stdin.end();
  child.kill();
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 3000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

test('macOS arm64 dock icon preference defaults to true, persists alongside language, and rejects non-booleans', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-dock-pref-'));
  try {
    const pref = I18N.createPreferences(dir);
    assert.equal(pref.readDockIcon(), true);

    pref.write('en');
    assert.equal(pref.writeDockIcon(false), false);
    assert.equal(I18N.createPreferences(dir).readDockIcon(), false);
    assert.equal(I18N.createPreferences(dir).read(), 'en');

    assert.equal(pref.writeDockIcon(true), true);
    assert.equal(I18N.createPreferences(dir).readDockIcon(), true);
    assert.equal(I18N.createPreferences(dir).read(), 'en');

    assert.throws(() => pref.writeDockIcon('false'));
    assert.throws(() => pref.writeDockIcon(null));
    assert.equal(I18N.createPreferences(dir).readDockIcon(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isMacArm64DockSupported only enables the setting on macOS arm64 Tauri builds', () => {
  assert.equal(isMacArm64DockSupported({ platform: 'macos', toolkit_arch: 'arm64', desktop_host: 'tauri' }), true);
  assert.equal(isMacArm64DockSupported({ platform: 'macos', toolkit_arch: 'x64', desktop_host: 'tauri' }), false);
  assert.equal(isMacArm64DockSupported({ platform: 'macos', toolkit_arch: 'arm64', desktop_host: null }), false);
  assert.equal(isMacArm64DockSupported({ platform: 'windows', toolkit_arch: 'arm64', desktop_host: 'windows' }), false);
  assert.equal(isMacArm64DockSupported({ platform: 'linux', toolkit_arch: 'arm64', desktop_host: null }), false);
});

test('Tauri macOS host wires arm64 startup and runtime activation policy for dock icon setting', () => {
  const mainRs = fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'src', 'main.rs'), 'utf8');
  const macosRs = fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'src', 'macos.rs'), 'utf8');
  const brokerRs = fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'src', 'broker.rs'), 'utf8');

  assert.match(mainRs, /#\[cfg\(all\(target_os = "macos", target_arch = "aarch64"\)\)\]/);
  assert.match(mainRs, /macos::read_dock_icon_preference\(&data_dir\)/);
  assert.match(mainRs, /app\.set_activation_policy\(policy\)/);

  assert.match(macosRs, /data_dir\.join\("ui-preferences\.json"\)/);
  assert.match(macosRs, /state\.get\("mac_dock_icon"\)/);
  assert.match(macosRs, /tauri::ActivationPolicy::Regular/);
  assert.match(macosRs, /tauri::ActivationPolicy::Accessory/);
  assert.match(macosRs, /pub fn set_dock_icon_visible\(/);

  assert.match(brokerRs, /"set_dock_icon_visible"\s*=>\s*macos::set_dock_icon_visible\(&context\.app, params\)/);
});

test('dock icon HTTP route bridges Tauri host and persists preference on macOS arm64', {
  skip: process.platform !== 'darwin',
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-dock-http-'));
  const port = await freePort();
  const missingTypeless = path.join(dir, 'Typeless.app', 'Contents', 'MacOS', 'Typeless');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    typeless_exe: missingTypeless,
    userdata_dir: path.join(dir, 'userdata'),
    device_cache_dir: path.join(dir, 'cache'),
    manager_port: port,
  }, null, 2));

  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'manager.js'),
    '--desktop-host', 'tauri',
    '--toolkit-arch', 'arm64',
    '--data-dir', dir,
    '--manager-port', String(port),
  ], {
    env: { ...process.env, TYPELESS_DATA_DIR: dir, TYPELESS_EXE: missingTypeless, TYPELESS_MANAGER_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const hostRequests = [];
  let failNextHostCall = false;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    hostRequests.push(message);
    if (failNextHostCall) {
      failNextHostCall = false;
      child.stdin.write(JSON.stringify({
        id: message.id,
        ok: false,
        error: { code: 'DOCK_POLICY_ERROR', message: 'mock dock failure' },
      }) + '\n');
      return;
    }
    child.stdin.write(JSON.stringify({
      id: message.id,
      ok: true,
      result: { visible: message.params?.visible },
    }) + '\n');
  });

  try {
    await waitForReady(port, child);

    const initialEnv = await httpJson(port, 'GET', '/api/env');
    assert.equal(initialEnv.statusCode, 200);
    assert.equal(initialEnv.json.data.mac_dock_icon_supported, true);
    assert.equal(initialEnv.json.data.mac_dock_icon_visible, true);

    const disableRes = await httpJson(port, 'POST', '/api/preferences/dock-icon', { visible: false });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json.status, 'OK');
    assert.equal(disableRes.json.data.visible, false);
    assert.equal(hostRequests.length, 1);
    assert.equal(hostRequests[0].method, 'set_dock_icon_visible');
    assert.deepEqual(hostRequests[0].params, { visible: false });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ui-preferences.json'), 'utf8')).mac_dock_icon, false);

    const readRes = await httpJson(port, 'GET', '/api/preferences/dock-icon');
    assert.equal(readRes.statusCode, 200);
    assert.deepEqual(readRes.json.data, { supported: true, visible: false });

    const invalidRes = await httpJson(port, 'POST', '/api/preferences/dock-icon', { visible: 'yes' });
    assert.equal(invalidRes.statusCode, 400);
    assert.equal(hostRequests.length, 1);

    failNextHostCall = true;
    const failedRes = await httpJson(port, 'POST', '/api/preferences/dock-icon', { visible: true });
    assert.equal(failedRes.statusCode, 409);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ui-preferences.json'), 'utf8')).mac_dock_icon, false);
  } finally {
    rl.close();
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dock icon HTTP route rejects macOS x64 builds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-dock-x64-'));
  const port = await freePort();
  const missingTypeless = path.join(dir, 'Typeless');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    typeless_exe: missingTypeless,
    userdata_dir: path.join(dir, 'userdata'),
    device_cache_dir: path.join(dir, 'cache'),
    manager_port: port,
  }, null, 2));

  const child = spawn(process.execPath, [
    path.join(__dirname, '..', 'manager.js'),
    '--desktop-host', 'tauri',
    '--toolkit-arch', 'x64',
    '--data-dir', dir,
    '--manager-port', String(port),
  ], {
    env: { ...process.env, TYPELESS_DATA_DIR: dir, TYPELESS_EXE: missingTypeless, TYPELESS_MANAGER_PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    await waitForReady(port, child);
    const envRes = await httpJson(port, 'GET', '/api/env');
    assert.equal(envRes.statusCode, 200);
    assert.equal(envRes.json.data.mac_dock_icon_supported, false);

    const postRes = await httpJson(port, 'POST', '/api/preferences/dock-icon', { visible: false });
    assert.equal(postRes.statusCode, 409);
    assert.equal(postRes.json.status, 'FAIL');
  } finally {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
