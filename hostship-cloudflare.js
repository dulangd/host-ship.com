'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const RELEASE_API_URL = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const FALLBACK_RELEASE = Object.freeze({
  version: '2026.12.0',
  sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-linux-amd64'
});
const PREVIOUS_RELEASE = Object.freeze({
  version: '2026.11.2',
  sha256: '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf',
  url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-amd64'
});

const HOME = process.env.HOME || '/home/container';
const STATE_ROOT = path.resolve(
  process.env.CF_STATE_DIR || path.join(HOME, '.hostship-node', 'cloudflared')
);
const RELEASE_CHECK_TIMEOUT_MS = 12000;
const BINARY_DOWNLOAD_TIMEOUT_MS = 60000;

function parseReleaseMetadata(release) {
  if (!release || release.draft === true || release.prerelease === true) {
    throw new Error('latest release is draft or prerelease');
  }

  const version = String(release.tag_name || '').replace(/^v/, '');
  if (!/^\\d{4}\\.\\d+\\.\\d+$/.test(version)) {
    throw new Error('latest release tag is invalid');
  }

  const asset = Array.isArray(release.assets)
    ? release.assets.find(item => item && item.name === 'cloudflared-linux-amd64')
    : null;
  if (!asset) throw new Error('latest release linux-amd64 asset is missing');

  const expectedUrl =
    'https://github.com/cloudflare/cloudflared/releases/download/' +
    version + '/cloudflared-linux-amd64';
  const url = String(asset.browser_download_url || '');
  if (url !== expectedUrl) throw new Error('latest release asset URL is invalid');

  let sha256 = String(asset.digest || '').match(/^sha256:([a-f0-9]{64})$/i)?.[1] || '';
  if (!sha256) {
    sha256 = String(release.body || '').match(/cloudflared-linux-amd64:\\s*([a-f0-9]{64})/i)?.[1] || '';
  }
  if (!/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error('latest release SHA-256 is missing');
  }

  return { version, sha256: sha256.toLowerCase(), url };
}

function normalizeTunnelProtocol(value) {
  const protocol = String(value || 'http2').trim().toLowerCase();
  if (!['auto', 'http2', 'quic'].includes(protocol)) {
    throw new Error('CF_TUNNEL_PROTOCOL must be auto, http2, or quic');
  }
  return protocol;
}

async function fetchLatestRelease() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELEASE_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(RELEASE_API_URL, {
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'hostship-cloudflared-updater/1'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    if (!response.ok) throw new Error('GitHub release API HTTP ' + response.status);
    return parseReleaseMetadata(await response.json());
  } finally {
    clearTimeout(timer);
  }
}

async function ensureReleaseBinary(release) {
  const stateDir = path.join(STATE_ROOT, release.version);
  const binary = path.join(stateDir, 'cloudflared');
  await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(binary)) {
    try {
      const data = await fsp.readFile(binary);
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (hash === release.sha256) {
        await fsp.chmod(binary, 0o755);
        return { binary, version: release.version, source: 'cache' };
      }
    } catch {}
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BINARY_DOWNLOAD_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(release.url, {
      redirect: 'follow',
      headers: { 'user-agent': 'hostship-cloudflared-updater/1' },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error('cloudflared download HTTP ' + response.status);

  const data = Buffer.from(new Uint8Array(await response.arrayBuffer()));
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  if (hash !== release.sha256) throw new Error('cloudflared SHA256 mismatch');

  const tmp = binary + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    await fsp.writeFile(tmp, data, { mode: 0o700, flag: 'wx' });
    await fsp.chmod(tmp, 0o755);
    await fsp.rename(tmp, binary);
  } catch (error) {
    try { await fsp.unlink(tmp); } catch {}
    throw error;
  }
  return { binary, version: release.version, source: 'download' };
}

async function downloadBinary() {
  let latest = null;
  try {
    latest = await fetchLatestRelease();
  } catch (error) {
    const reason = String(error?.message || error).replace(/\\s+/g, ' ').slice(0, 160);
    console.log('CF_RELEASE_CHECK_FAILED fallback_version=' + FALLBACK_RELEASE.version + ' reason=' + reason);
  }

  const candidates = [];
  for (const release of [latest, FALLBACK_RELEASE, PREVIOUS_RELEASE]) {
    if (release && !candidates.some(item => item.version === release.version)) {
      candidates.push(release);
    }
  }

  let lastError = null;
  for (const release of candidates) {
    try {
      const result = await ensureReleaseBinary(release);
      if (latest && result.version !== latest.version) {
        console.log('CF_BINARY_FALLBACK version=' + result.version + ' latest=' + latest.version);
      }
      console.log(
        'CF_BINARY_READY version=' + result.version +
        ' source=' + result.source +
        ' update_policy=latest-stable-on-start'
      );
      return result;
    } catch (error) {
      lastError = error;
      const reason = String(error?.message || error).replace(/\\s+/g, ' ').slice(0, 160);
      console.log('CF_BINARY_CANDIDATE_FAILED version=' + release.version + ' reason=' + reason);
    }
  }

  throw new Error('no verified cloudflared binary available: ' + String(lastError?.message || lastError || 'unknown'));
}

function normalizeHostname(value) {
  const host = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (!host) return '';
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host) || !host.includes('.')) {
    throw new Error('CF_TUNNEL_HOSTNAME invalid');
  }
  return host;
}

async function downloadBinary() {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });

  if (fs.existsSync(BINARY)) {
    try {
      const data = await fsp.readFile(BINARY);
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      if (hash === SHA256) {
        await fsp.chmod(BINARY, 0o755);
        console.log('CF_BINARY_READY version=' + VERSION + ' source=cache');
        return;
      }
    } catch {}
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45000);
  let response;
  try {
    response = await fetch(DOWNLOAD_URL, {
      redirect: 'follow',
      headers: { 'user-agent': 'hostship-cloudflared-bootstrap/1' },
      signal: ctl.signal
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error('cloudflared download HTTP ' + response.status);

  const data = Buffer.from(new Uint8Array(await response.arrayBuffer()));
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  if (hash !== SHA256) throw new Error('cloudflared SHA256 mismatch');

  const tmp = BINARY + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, data, { mode: 0o755 });
  await fsp.rename(tmp, BINARY);
  await fsp.chmod(BINARY, 0o755);
  console.log('CF_BINARY_READY version=' + VERSION + ' source=download');
}

function cfWsUri({ uuid, wsPath, hostname, label }) {
  const host = normalizeHostname(hostname);
  if (!host) throw new Error('CF hostname missing');
  const q = new URLSearchParams({
    encryption: 'none',
    security: 'tls',
    sni: host,
    fp: 'chrome',
    alpn: 'http/1.1',
    type: 'ws',
    path: wsPath,
    host
  });
  return (
    'vless://' + uuid + '@' + host + ':443?' + q.toString() +
    '#' + encodeURIComponent(label || 'HostShip-01-CF-Tunnel')
  );
}

async function waitForEdgeHealth(hostname, {
  child = null,
  timeoutMs = 120000,
  getSpawnError = () => null
} = {}) {
  const host = normalizeHostname(hostname);
  const url = 'https://' + host + '/health';
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'edge_not_reachable';

  while (Date.now() < deadline) {
    const spawnError = getSpawnError();
    if (spawnError) {
      return { ready: false, reason: 'cloudflared_spawn_error=' + String(spawnError.code || spawnError.message || 'unknown') };
    }
    if (child && child.exitCode !== null) {
      return { ready: false, reason: 'cloudflared_exited_code=' + String(child.exitCode) };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': 'hostship-cloudflare-edge-check/1',
          'cache-control': 'no-cache'
        },
        redirect: 'follow',
        signal: controller.signal
      });
      if (!response.ok) {
        lastReason = 'edge_http_' + response.status;
      } else {
        const health = await response.json();
        if (health && health.ok === true && health.service === 'hostship-native-node') {
          return { ready: true, health };
        }
        lastReason = 'unexpected_origin_health';
      }
    } catch (error) {
      lastReason = String(error?.name === 'AbortError' ? 'edge_request_timeout' : (error?.code || error?.message || 'edge_request_failed')).replace(/\\s+/g, '_').slice(0, 120);
    } finally {
      clearTimeout(timer);
    }

    await new Promise(resolve => setTimeout(resolve, 2500));
  }

  return { ready: false, reason: lastReason };
}

async function stopCloudflareTunnel(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.removeListener('exit', done);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done();
    }, 4000);
    child.once('exit', done);
    try { child.kill('SIGTERM'); } catch { done(); }
  });
}

async function startCloudflareTunnel({ token, hostname, timeoutMs = 120000 }) {
  const tunnelToken = String(token || '').trim();
  const host = normalizeHostname(hostname);

  if (!tunnelToken && !host) {
    console.log('CF_TUNNEL_STANDBY ready_for_config=yes');
    return { configured: false, ready: false, child: null };
  }
  if (!tunnelToken || !host) {
    console.log(
      'CF_TUNNEL_STANDBY ready_for_config=yes missing=' +
      (!tunnelToken ? 'token' : 'hostname')
    );
    return { configured: false, ready: false, child: null };
  }

  let child = null;
  try {
    const binaryInfo = await downloadBinary();
    const tunnelProtocol = normalizeTunnelProtocol(process.env.CF_TUNNEL_PROTOCOL || 'http2');

    let spawnError = null;
    child = spawn(
      binaryInfo.binary,
      ['tunnel', '--protocol', tunnelProtocol, '--no-autoupdate', '--loglevel', 'warn', 'run'],
      {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: {
          ...process.env,
          TUNNEL_TOKEN: tunnelToken
        }
      }
    );
    child.once('error', error => { spawnError = error; });

    const edge = await waitForEdgeHealth(host, {
      child,
      timeoutMs,
      getSpawnError: () => spawnError
    });

    if (!edge.ready) {
      await stopCloudflareTunnel(child);
      console.log('CF_TUNNEL_EDGE_FAILED hostname=' + host + ' reason=' + edge.reason);
      return { configured: true, ready: false, child: null, hostname: host, reason: edge.reason };
    }

    console.log('CF_TUNNEL_EDGE_READY hostname=' + host + ' origin_health=yes protocol=' + tunnelProtocol + ' cloudflared=' + binaryInfo.version);
    return { configured: true, ready: true, child, hostname: host, health: edge.health };
  } catch (error) {
    if (child) await stopCloudflareTunnel(child);
    const reason = String(error?.message || error).replace(/\\s+/g, ' ').slice(0, 180);
    console.log('CF_TUNNEL_START_FAILED reason=' + reason);
    return { configured: true, ready: false, child: null, hostname: host, reason };
  }
}

module.exports = {
  startCloudflareTunnel,
  waitForEdgeHealth,
  stopCloudflareTunnel,
  cfWsUri,
  normalizeHostname,
  parseReleaseMetadata,
  normalizeTunnelProtocol
};
