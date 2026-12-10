#!/usr/bin/env node
/**
 * Antigravity「技能组 (Skill Groups)」Sidecar 服务入口。
 * 同时支持：
 * 1. Antigravity Sidecar 运行时（sidecar_sdk：提供 `/` 快捷侧栏与 `/manage` 完整管理页）；
 * 2. 独立 loopback HTTP 服务模式（--standalone-port，用于本地调试与自动化测试）。
 */
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSkillGroupsEngine } from './groups-core.mjs';

const PANEL_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(PANEL_DIR, '..', '..');
const MAX_BODY_BYTES = 512 * 1024;

function readStatic(file) {
  return readFileSync(join(PANEL_DIR, file), 'utf8');
}

function getCliFlag(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return String(process.argv[idx + 1] || '').trim();
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => typeof a === 'string' && a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : '';
}

function isLoopbackHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase();
  return /^127\.0\.0\.1(?::\d+)?$/.test(h) || /^localhost(?::\d+)?$/.test(h) || /^\[::1\](?::\d+)?$/.test(h);
}

function isLoopbackOrigin(rawOrigin) {
  if (!rawOrigin) return true;
  try {
    const u = new URL(String(rawOrigin));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function safeTokenEq(a, b) {
  const sa = Buffer.from(String(a || ''), 'utf8');
  const sb = Buffer.from(String(b || ''), 'utf8');
  return sa.length > 0 && sa.length === sb.length && crypto.timingSafeEqual(sa, sb);
}

export async function bootSkillGroupsRuntime(options = {}) {
  const engine = options.engine || createSkillGroupsEngine(options.engineOptions || {});
  // 首次启动即确保分组文件就绪（自动导入 DSH 8 组并收编前缀）
  await engine.ensureInitialized();

  let sidecarApp = null;
  let webServer = null;
  let boundPort = null;
  const standaloneToken = String(
    options.standaloneToken || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || crypto.randomBytes(24).toString('hex')
  );

  const pickConvId = (data) => {
    const fromData = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
    if (fromData) return fromData;
    const fromSdk = typeof sidecarApp?.config?.conversationId === 'string' ? sidecarApp.config.conversationId.trim() : '';
    return fromSdk || '';
  };

  async function dispatchApi(pathname, data = {}) {
    const reqCtx = {
      conversationId: pickConvId(data),
      cwd: typeof data?.cwd === 'string' ? data.cwd : '',
      scopeMode: typeof data?.scopeMode === 'string' ? data.scopeMode : 'auto',
    };
    if (pathname === '/api/state') {
      return await engine.getState(reqCtx);
    }
    if (pathname === '/api/set') {
      return await engine.setEnabledGroups({
        ...reqCtx,
        enabled: data.enabled,
        persistAsWorkspaceDefault: data.persistAsWorkspaceDefault === true,
      });
    }
    if (pathname === '/api/sync') {
      return await engine.syncCurrentScope(reqCtx);
    }
    if (pathname === '/api/unhide-global') {
      const ids = Array.isArray(data.groupIds) ? data.groupIds : [];
      await engine.unhideInGlobal(ids);
      return await engine.getState(reqCtx);
    }
    if (pathname === '/api/catalog') {
      return await engine.getCatalog(reqCtx);
    }
    if (pathname === '/api/groups') {
      return await engine.saveGroupsDoc({
        ...reqCtx,
        groups: data.groups,
        defaults: data.defaults,
        renamedFromTo: data.renamedFromTo,
      });
    }
    if (pathname === '/api/auto-group') {
      return await engine.runAutoGroup({
        ...reqCtx,
        mode: data.mode,
      });
    }
    if (pathname === '/api/smart-group-preview') {
      return await engine.planSmartAutoGroup({
        ...reqCtx,
        model: typeof data?.model === 'string' ? data.model : undefined,
      });
    }
    if (pathname === '/api/smart-group-apply') {
      return await engine.applySmartAutoGroup({
        ...reqCtx,
        proposals: data.proposals,
      });
    }
    return { ok: false, error: `未知接口: ${pathname}` };
  }

  function renderHtml(viewMode) {
    return readStatic('ui.html').replace('__SG_VIEW_MODE__', viewMode === 'full' ? 'full' : 'aux');
  }

  const hasSidecarHostEnv = Boolean(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN
  );

  if (hasSidecarHostEnv && options.forceStandalone !== true) {
    const { SidecarApp, Response } = await import('sidecar_sdk');
    sidecarApp = new SidecarApp();
    const noStore = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };
    const logoPath = join(PLUGIN_ROOT, 'assets', 'logo.svg');

    sidecarApp.page('/', () => new Response(renderHtml('aux'), { contentType: 'text/html; charset=utf-8', headers: noStore }));
    sidecarApp.page('/manage', () => new Response(renderHtml('full'), { contentType: 'text/html; charset=utf-8', headers: noStore }));
    sidecarApp.page('/ui.js', () => new Response(readStatic('ui.js'), { contentType: 'application/javascript; charset=utf-8', headers: noStore }));
    sidecarApp.page('/ui.css', () => new Response(readStatic('ui.css'), { contentType: 'text/css; charset=utf-8', headers: noStore }));
    if (existsSync(logoPath)) {
      sidecarApp.page('/assets/logo.svg', () => new Response(readFileSync(logoPath, 'utf8'), { contentType: 'image/svg+xml; charset=utf-8', headers: noStore }));
    }

    const wrap = (route) => async (data) => {
      try {
        return await dispatchApi(route, data || {});
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    };

    sidecarApp.api('/api/state', wrap('/api/state'), 'GET');
    sidecarApp.api('/api/catalog', wrap('/api/catalog'), 'GET');
    for (const postRoute of ['/api/set', '/api/sync', '/api/unhide-global', '/api/groups', '/api/auto-group', '/api/smart-group-preview', '/api/smart-group-apply']) {
      sidecarApp.api(postRoute, wrap(postRoute), 'POST');
    }

    await sidecarApp.run();
    boundPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || null;
  } else {
    const rawPort = options.standalonePort !== undefined
      ? Number(options.standalonePort)
      : Number(getCliFlag('--standalone-port') || 0);
    const listenPort = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 0;
    const logoPath = join(PLUGIN_ROOT, 'assets', 'logo.svg');

    webServer = createServer(async (req, res) => {
      if (!isLoopbackHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
        return;
      }
      if (!isLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return;
      }
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && parsed.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderHtml('aux'));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/manage') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderHtml('full'));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/ui.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(readStatic('ui.js'));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/ui.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(readStatic('ui.css'));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/assets/logo.svg' && existsSync(logoPath)) {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(readFileSync(logoPath, 'utf8'));
        return;
      }
      if (req.method === 'GET' && parsed.pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(
          `window.__ANTIGRAVITY_SIDECAR_CONFIG__ = { token: ${JSON.stringify(standaloneToken)} };\n` +
          `window.sidecar = window.sidecar || { conversationId: "" };`
        );
        return;
      }
      if (parsed.pathname.startsWith('/api/')) {
        if (!safeTokenEq(req.headers['x-sidecar-token'], standaloneToken)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized sidecar token' }));
          return;
        }
        if (req.method === 'GET') {
          try {
            const params = Object.fromEntries(parsed.searchParams.entries());
            const out = await dispatchApi(parsed.pathname, params);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
          return;
        }
        if (req.method === 'POST') {
          const chunks = [];
          let bytes = 0;
          let aborted = false;
          req.on('data', (c) => {
            bytes += c.length;
            if (bytes > MAX_BODY_BYTES) {
              aborted = true;
              req.destroy();
              if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
              }
              return;
            }
            chunks.push(c);
          });
          req.on('end', async () => {
            if (aborted || res.headersSent) return;
            try {
              const raw = Buffer.concat(chunks).toString('utf8').trim();
              const body = raw ? JSON.parse(raw) : {};
              const params = Object.fromEntries(parsed.searchParams.entries());
              const out = await dispatchApi(parsed.pathname, { ...params, ...body });
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(out));
            } catch (err) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
            }
          });
          return;
        }
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise((resolveListen, rejectListen) => {
      webServer.on('error', rejectListen);
      webServer.listen(listenPort, '127.0.0.1', () => {
        boundPort = webServer.address().port;
        resolveListen();
      });
    });
  }

  async function shutdown() {
    if (sidecarApp) {
      try { await sidecarApp.close(); } catch {}
    }
    if (webServer) {
      await new Promise((resClose) => {
        try {
          webServer.close(() => resClose());
          webServer.closeAllConnections?.();
        } catch {
          resClose();
        }
      });
    }
  }

  return {
    port: boundPort,
    standaloneToken,
    engine,
    dispatchApi,
    shutdown,
  };
}

const isDirect = (() => {
  if (!process.argv[1]) return false;
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
  } catch {
    return false;
  }
})();

if (isDirect) {
  let rt = null;
  const stop = async () => {
    const timer = setTimeout(() => process.exit(0), 1500);
    timer.unref?.();
    try { await rt?.shutdown?.(); } finally {
      clearTimeout(timer);
      process.exit(0);
    }
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());

  bootSkillGroupsRuntime().then((runtime) => {
    rt = runtime;
    if (!process.env.ANTIGRAVITY_SIDECAR_WEB_PORT && runtime.port) {
      console.log(`Skill Groups 独立调试面板已启动: http://127.0.0.1:${runtime.port}/manage`);
    }
  }).catch((err) => {
    console.error('Skill Groups Sidecar 启动失败:', err?.message || err);
    process.exitCode = 1;
  });
}
