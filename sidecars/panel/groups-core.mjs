/**
 * Antigravity「技能组 (Skill Groups)」核心数据与同步引擎。
 *
 * 移植自 DSH 插件 @lanfeng97/dsh-skill-groups，并针对 Antigravity 做了双端隔离适配：
 * 1. 工作区模式：把遮蔽占位写入 <projectRoot>/_agents/skills/_hidden-<name>/SKILL.md，
 *    绝不触碰 <projectRoot>/.agents/ 或 <projectRoot>/.dsh/，避免与 DSH 互相干扰。
 * 2. 全局兜底模式：无工作区会话（outside-of-project）时，把遮蔽占位写入
 *    ~/.gemini/config/skills/_hidden-<name>/SKILL.md；若被遮蔽的技能真身恰好位于
 *    ~/.gemini/config/skills/<name>/（如 godot-master / ego-browser），先无损暂存至
 *    ~/.gemini/config/skill-groups/stash/<name>/，重新启用时原样移回。
 * 3. 两条数据铁律：坏 JSON 自动降级为空状态，所有写盘均通过 .tmp 原子重命名完成。
 */
import { existsSync, lstatSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELF_PROTECTED_SKILLS, buildSmartGroupPlan, callHydrogenClassifier } from './smart-classify.mjs';

export const FORMAT_VERSION = 1;
export const STUB_MARKER = '由 agy-skill-groups 生成';
const GROUP_NAME_MAX = 60;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 组名校验：非空、<=60 字、无控制字符、非保留字 default。 */
export function isValidGroupName(name) {
  return (
    typeof name === 'string' &&
    name.trim() !== '' &&
    name.length <= GROUP_NAME_MAX &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f]/.test(name) &&
    name !== 'default'
  );
}

/** 原子写 UTF-8 JSON（先写 .tmp 再 rename）。 */
export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    await rename(tmp, file);
  } catch {
    // Windows 索引器短暂占用时稍候重试一次
    await new Promise((r) => setTimeout(r, 40));
    await rename(tmp, file);
  }
}

async function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 解析路径是否为真实存在的目录（跟随 Junction / Symlink）。 */
function isDirFollowLinks(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/** 判断路径本身是否为链接节点（Symlink / Junction）。 */
function isLinkNode(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 向上查找最近的含 .git 目录，找不到则退回 cwd 本身。 */
export function findProjectRoot(cwd) {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(cwd);
    current = parent;
  }
}

/** 将 file:// URI 转为本地绝对路径。 */
export function fileUriToLocalPath(uri) {
  if (typeof uri !== 'string' || !uri.trim().toLowerCase().startsWith('file://')) return null;
  try {
    return resolve(fileURLToPath(uri));
  } catch {
    return null;
  }
}

function scalarOf(raw) {
  const value = raw.trim();
  if (value === '') return '';
  const first = value[0];
  if (first === '"' || first === "'") {
    const last = value.lastIndexOf(first);
    if (last > 0) return value.slice(1, last);
  }
  return value;
}

export function booleanOf(raw) {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === 'yes' || value === 'on' || value === '1') return true;
  if (value === 'false' || value === 'no' || value === 'off' || value === '0') return false;
  return undefined;
}

/** 解析 SKILL.md frontmatter（支持块标量与 metadata 嵌套）。 */
export function parseSkillFile(text) {
  if (typeof text !== 'string') return undefined;
  const source = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;

  const fields = new Map();
  let index = 1;
  while (index < end) {
    const line = lines[index];
    index += 1;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = match[1];
    const rest = match[2];
    if (/^[|>][-+]?$/.test(rest.trim())) {
      const collected = [];
      while (index < end) {
        const next = lines[index];
        if (next.trim() === '') {
          collected.push('');
          index += 1;
          continue;
        }
        if (/^\s/.test(next)) {
          collected.push(next.replace(/^\s+/, ''));
          index += 1;
          continue;
        }
        break;
      }
      fields.set(key, collected.join(' ').trim());
      continue;
    }
    if (rest.trim() === '') {
      const nested = {};
      while (index < end) {
        const next = lines[index];
        if (next.trim() === '') {
          index += 1;
          continue;
        }
        if (!/^\s/.test(next)) break;
        const child = /^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(next);
        if (child !== null) nested[child[1]] = scalarOf(child[2]);
        index += 1;
      }
      fields.set(key, Object.keys(nested).length > 0 ? nested : '');
      continue;
    }
    fields.set(key, scalarOf(rest));
  }

  const name = (fields.get('name') ?? '').trim();
  const description = (fields.get('description') ?? '').trim();
  if (!KEBAB_RE.test(name) || description === '') return undefined;
  const disableModel = booleanOf(fields.get('disable-model-invocation'));
  const userInvocable = booleanOf(fields.get('user-invocable'));
  const rawMetadata = fields.get('metadata');
  const metadata = rawMetadata !== null && typeof rawMetadata === 'object' ? rawMetadata : {};
  return {
    name,
    description,
    modelInvocable: disableModel !== true,
    userInvocable: userInvocable !== false,
    author: typeof metadata.author === 'string' ? metadata.author.trim() : undefined,
    url: typeof metadata.url === 'string' ? metadata.url.trim() : undefined,
    body: lines.slice(end + 1).join('\n').replace(/^\n+/, ''),
  };
}

export async function readSkillFile(file) {
  try {
    return parseSkillFile(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function normalizeDefaults(raw, groups) {
  const list = raw !== null && typeof raw === 'object' && Array.isArray(raw.enabled) ? raw.enabled : [];
  const known = groups === undefined ? undefined : new Set(Object.keys(groups));
  const enabled = [...new Set(list.filter((id) => isValidGroupName(id) && (known === undefined || known.has(id))))].sort();
  return { enabled };
}

export function normalizeGroups(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'groups 必须是以组名为键的对象' };
  }
  const groups = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isValidGroupName(id)) {
      return { ok: false, error: `组名「${id}」不可用（不能为空、不超过 ${GROUP_NAME_MAX} 字、不能为 default 或含控制字符）` };
    }
    if (value === null || typeof value !== 'object') {
      return { ok: false, error: `组「${id}」必须是一个对象` };
    }
    const prefixes = Array.isArray(value.prefixes)
      ? [...new Set(value.prefixes.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()))]
      : [];
    const skills = Array.isArray(value.skills)
      ? [...new Set(value.skills.filter((n) => typeof n === 'string' && KEBAB_RE.test(n)))].sort()
      : [];
    groups[id] = { prefixes, skills };
  }
  return { ok: true, groups };
}

export async function readGroupFile(file) {
  const empty = { version: FORMAT_VERSION, groups: {}, defaults: { enabled: [] } };
  const parsed = await readJsonSafe(file, null);
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.groups !== 'object' || parsed.groups === null) {
    return empty;
  }
  const groups = {};
  for (const [id, raw] of Object.entries(parsed.groups)) {
    if (!isValidGroupName(id) || raw === null || typeof raw !== 'object') continue;
    groups[id] = {
      title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : id,
      prefixes: Array.isArray(raw.prefixes)
        ? [...new Set(raw.prefixes.filter((p) => typeof p === 'string' && p.trim() !== '').map((p) => p.trim()))]
        : [],
      skills: Array.isArray(raw.skills)
        ? [...new Set(raw.skills.filter((n) => typeof n === 'string' && KEBAB_RE.test(n)))].sort()
        : [],
    };
  }
  const defaults = normalizeDefaults(parsed.defaults, groups);
  return { version: FORMAT_VERSION, groups, defaults };
}

export async function readSourceRegistry(file) {
  const empty = { version: FORMAT_VERSION, sources: {} };
  const parsed = await readJsonSafe(file, null);
  if (parsed === null || typeof parsed !== 'object' || parsed.sources === null || typeof parsed.sources !== 'object') {
    return empty;
  }
  const sources = {};
  for (const [id, raw] of Object.entries(parsed.sources)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || raw === null || typeof raw !== 'object') continue;
    sources[id] = {
      label: typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : id,
      url: typeof raw.url === 'string' && raw.url.trim() !== '' ? raw.url.trim() : undefined,
      skills: Array.isArray(raw.skills) ? [...new Set(raw.skills.filter((n) => typeof n === 'string'))] : [],
    };
  }
  return { version: FORMAT_VERSION, sources };
}

export function slugOf(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function resolveSource(skill, registry, lockMap) {
  for (const [id, entry] of Object.entries(registry?.sources ?? {})) {
    if (entry.skills.includes(skill.name)) return { id, label: entry.label, url: entry.url, kind: 'registry' };
  }
  const lockEntry = lockMap instanceof Map ? lockMap.get(skill.name) : undefined;
  if (lockEntry && typeof lockEntry.source === 'string' && lockEntry.source.trim() !== '') {
    const label = lockEntry.source.trim();
    const subPlugin = typeof lockEntry.pluginName === 'string' && lockEntry.pluginName.trim() !== ''
      ? lockEntry.pluginName.trim()
      : undefined;
    return {
      id: slugOf(label),
      label,
      url: typeof lockEntry.sourceUrl === 'string' && lockEntry.sourceUrl.trim() !== '' ? lockEntry.sourceUrl.trim() : undefined,
      kind: 'lock',
      ...(subPlugin ? { subPlugin } : {}),
    };
  }
  if (typeof skill.pluginName === 'string' && skill.pluginName.trim() !== '') {
    const label = skill.pluginName.trim();
    return { id: slugOf(label), label, kind: 'plugin' };
  }
  const looksLikeUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v.trim());
  const link = looksLikeUrl(skill.url) ? skill.url : looksLikeUrl(skill.author) ? skill.author : undefined;
  if (link !== undefined) {
    const github = /github\.com\/([^/]+)(?:\/([^/#?]+))?/i.exec(link);
    if (github !== null) {
      const owner = github[1];
      const repo = typeof github[2] === 'string' ? github[2].replace(/\.git$/, '') : '';
      if (repo !== '') return { id: slugOf(owner), label: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}`, kind: 'meta' };
      return { id: slugOf(owner), label: owner, url: `https://github.com/${owner}`, kind: 'meta' };
    }
    return { id: slugOf(link.replace(/^https?:\/\//, '')), label: link, url: link, kind: 'meta' };
  }
  if (typeof skill.author === 'string' && skill.author.trim() !== '') {
    return { id: slugOf(skill.author), label: skill.author.trim(), kind: 'meta' };
  }
  return null;
}

export function flattenGroups(groups) {
  const idOrder = Object.keys(groups).sort();
  const buckets = new Map();
  for (const id of idOrder) {
    for (const name of groups[id].skills ?? []) {
      const list = buckets.get(name) ?? [];
      list.push(id);
      buckets.set(name, list);
    }
  }
  const owned = new Map();
  const duplicates = [];
  for (const [name, ids] of buckets) {
    owned.set(name, ids[0]);
    if (ids.length > 1) duplicates.push({ name, groups: ids });
  }
  return { owned, duplicates };
}

export function inactiveMembers(groups, enabledList) {
  const enabledSet = new Set(enabledList);
  const { owned } = flattenGroups(groups);
  const hidden = [];
  for (const [name, group] of owned) {
    if (!enabledSet.has(group)) hidden.push({ name, group });
  }
  return hidden;
}

export function stubDirName(name) {
  return `_hidden-${name}`;
}

export function stubText({ name, group, title }) {
  return [
    '---',
    `name: ${name}`,
    `description: '${STUB_MARKER}：${title}（${group}）组当前未启用，本文件为占位，不含任何指令'`,
    'disable-model-invocation: true',
    'user-invocable: false',
    '---',
    '',
    `本文件${STUB_MARKER}。`,
    '它存在的唯一目的：让同名 skill 在 Antigravity 的发现顺序里被屏蔽，不占上下文预算。',
    `在「技能组」侧栏面板中启用「${title}」后，本占位会自动清理。`,
    '',
  ].join('\n');
}

/** 估算一条 skill 目录项对模型上下文的大致 Token 消耗（含路径与排版开销）。 */
function estimateCatalogTokens(skill) {
  const text = `${skill.name} (${skill.path ?? ''}): ${skill.description ?? ''}`;
  return Math.max(12, Math.round(text.length / 3.2));
}

/**
 * 创建绑定本机环境（支持测试隔离路径注入）的 SkillGroupsEngine。
 */
export function createSkillGroupsEngine(options = {}) {
  const homeDir = resolve(options.homeDir || homedir());
  const geminiConfigDir = resolve(options.geminiConfigDir || join(homeDir, '.gemini', 'config'));
  const geminiSkillsDir = resolve(options.geminiSkillsDir || join(geminiConfigDir, 'skills'));
  const geminiPluginsDir = resolve(options.geminiPluginsDir || join(geminiConfigDir, 'plugins'));
  const builtinSkillsDir = resolve(options.builtinSkillsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'skills'));
  const builtinPluginsDir = resolve(options.builtinPluginsDir || join(homeDir, '.gemini', 'antigravity', 'builtin', 'plugins'));
  const agentsSkillsDir = resolve(options.agentsSkillsDir || join(homeDir, '.agents', 'skills'));
  const dshHome = resolve(options.dshHome || process.env.DSH_HOME || join(homeDir, '.dsh'));
  const appDataDir = resolve(options.appDataDir || join(homeDir, '.gemini', 'antigravity'));
  const dataDir = resolve(options.dataDir || join(geminiConfigDir, 'skill-groups'));
  const llmClassifyFn = typeof options.llmClassifyFn === 'function' ? options.llmClassifyFn : null;
  const defaultSmartModel = options.defaultSmartModel || 'hydrogen';
  const groupFile = join(dataDir, 'skill-groups.json');
  const sourceFile = join(dataDir, 'skill-sources.json');
  const globalStateFile = join(dataDir, 'global-state.json');
  const recentWorkspacesFile = join(dataDir, 'recent-workspaces.json');
  const stashDir = join(dataDir, 'stash');

  /** 读取工作区与全局的 .skill-lock.json，收集同包仓库安装映射（高优先级先命中）。 */
  async function readSkillLockMap(cwd) {
    const candidates = [];
    if (cwd && isDirFollowLinks(cwd)) {
      candidates.push(join(findProjectRoot(cwd), '.agents', '.skill-lock.json'));
    }
    candidates.push(
      join(dirname(agentsSkillsDir), '.skill-lock.json'),
      join(homeDir, '.codex', 'skills', '.skill-lock.json'),
      join(homeDir, '.codex', '.skill-lock.json')
    );

    const lockMap = new Map();
    for (const file of candidates) {
      const doc = await readJsonSafe(file, null);
      const entries = doc?.skills && typeof doc.skills === 'object' ? doc.skills : null;
      if (!entries) continue;
      for (const [skillName, raw] of Object.entries(entries)) {
        if (!raw || typeof raw !== 'object' || lockMap.has(skillName)) continue;
        if (typeof raw.source === 'string' && raw.source.trim() !== '') {
          lockMap.set(skillName, {
            source: raw.source.trim(),
            sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl.trim() : '',
            pluginName: typeof raw.pluginName === 'string' ? raw.pluginName.trim() : '',
          });
        }
      }
    }
    return lockMap;
  }

  /** 读取全局 config.json，了解哪些插件被禁用。 */
  async function readDisabledPlugins() {
    const cfg = await readJsonSafe(join(geminiConfigDir, 'config.json'), {});
    const plugins = cfg?.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
    const disabled = new Set();
    for (const [dirName, entry] of Object.entries(plugins)) {
      if (entry && entry.enabled === false) disabled.add(dirName);
    }
    return disabled;
  }

  /** 读取 ~/.gemini/config/skills.json 声明的额外技能目录。 */
  async function readSkillsJsonDirs() {
    const doc = await readJsonSafe(join(geminiConfigDir, 'skills.json'), null);
    const entries = Array.isArray(doc?.entries) ? doc.entries : [];
    const dirs = [];
    for (const entry of entries) {
      let raw = typeof entry?.path === 'string' ? entry.path.trim() : '';
      if (!raw) continue;
      if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(homeDir, raw.slice(2));
      dirs.push(resolve(raw));
    }
    return dirs;
  }

  /** 枚举所有已启用插件的 skills/ 子目录。 */
  async function readEnabledPluginSkillRoots() {
    const disabled = await readDisabledPlugins();
    const roots = [];
    for (const base of [geminiPluginsDir, builtinPluginsDir]) {
      if (!existsSync(base)) continue;
      let dirs = [];
      try {
        dirs = await readdir(base);
      } catch {
        continue;
      }
      for (const dirName of dirs) {
        if (disabled.has(dirName)) continue;
        const pJson = await readJsonSafe(join(base, dirName, 'plugin.json'), null);
        if (pJson?.disabled === true && !(await hasExplicitPluginEnable(dirName))) continue;
        const sk = join(base, dirName, 'skills');
        if (isDirFollowLinks(sk)) roots.push({ path: sk, pluginName: pJson?.name || dirName });
      }
    }
    return roots;
  }

  async function hasExplicitPluginEnable(dirName) {
    const cfg = await readJsonSafe(join(geminiConfigDir, 'config.json'), {});
    return cfg?.plugins?.[dirName]?.enabled === true;
  }

  /** 组装要扫描的根目录列表（按发现优先级从高到低）。 */
  async function collectScanRoots(cwd) {
    const roots = [];
    const seen = new Set();
    const pushRoot = (p, meta = {}) => {
      if (!p) return;
      const norm = resolve(p);
      if (seen.has(norm) || !isDirFollowLinks(norm)) return;
      seen.add(norm);
      roots.push({ path: norm, ...meta });
    };

    if (cwd && isDirFollowLinks(cwd)) {
      const projRoot = findProjectRoot(cwd);
      pushRoot(join(projRoot, '_agents', 'skills'), { scope: 'workspace' });
      pushRoot(join(projRoot, '.agents', 'skills'), { scope: 'workspace' });
    }
    pushRoot(geminiSkillsDir, { scope: 'global', isGeminiManagedRoot: true });
    for (const extra of await readSkillsJsonDirs()) {
      pushRoot(extra, { scope: 'global' });
    }
    pushRoot(agentsSkillsDir, { scope: 'global' });
    for (const plug of await readEnabledPluginSkillRoots()) {
      pushRoot(plug.path, { scope: 'plugin', pluginName: plug.pluginName });
    }
    pushRoot(builtinSkillsDir, { scope: 'builtin', isBuiltin: true });
    return roots;
  }

  /** 扫描全部可用 skill（自动跳过 _hidden-* 水印占位、补回全局 stash 中的实文件）。 */
  async function scanAllSkills(cwd) {
    const roots = await collectScanRoots(cwd);
    const seen = new Map();

    for (const rootInfo of roots) {
      let names = [];
      try {
        names = await readdir(rootInfo.path);
      } catch {
        continue;
      }
      for (const entryName of names) {
        if (entryName.startsWith('.')) continue;
        const fullEntry = join(rootInfo.path, entryName);
        if (!isDirFollowLinks(fullEntry)) continue;
        // Antigravity 不索引 skills/ 下的符号链接/Junction，但若是显式 skills.json 指向的目录里含真实文件夹仍可识别；
        // 扫描时跟随链接以防止丢失视图，同时标注 isLink 供诊断。
        const file = join(fullEntry, 'SKILL.md');
        if (!existsSync(file)) continue;
        let text;
        try {
          text = await readFile(file, 'utf8');
        } catch {
          continue;
        }
        if (text.includes(STUB_MARKER)) continue;
        const parsed = parseSkillFile(text);
        if (!parsed) continue;
        if (seen.has(parsed.name)) continue;
        seen.set(parsed.name, {
          name: parsed.name,
          description: parsed.description,
          path: file,
          root: rootInfo.path,
          scope: rootInfo.scope,
          isBuiltin: Boolean(rootInfo.isBuiltin),
          pluginName: rootInfo.pluginName || null,
          modelInvocable: parsed.modelInvocable,
          author: parsed.author,
          url: parsed.url,
          tokens: estimateCatalogTokens({ name: parsed.name, description: parsed.description, path: file }),
        });
      }
    }

    // 补充扫描全局 stash/（被全局模式暂存的真实技能，依然要在管理列表里可见可管理）
    if (isDirFollowLinks(stashDir)) {
      try {
        const stashed = await readdir(stashDir);
        for (const name of stashed) {
          if (seen.has(name)) continue;
          const file = join(stashDir, name, 'SKILL.md');
          if (!existsSync(file)) continue;
          const text = await readFile(file, 'utf8').catch(() => '');
          const parsed = parseSkillFile(text);
          if (!parsed) continue;
          seen.set(parsed.name, {
            name: parsed.name,
            description: parsed.description,
            path: file,
            root: geminiSkillsDir,
            scope: 'global',
            stashed: true,
            isBuiltin: false,
            pluginName: null,
            modelInvocable: parsed.modelInvocable,
            author: parsed.author,
            url: parsed.url,
            tokens: estimateCatalogTokens({ name: parsed.name, description: parsed.description, path: join(geminiSkillsDir, name, 'SKILL.md') }),
          });
        }
      } catch {
        // ignore
      }
    }

    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 将技能按 prefixes 收编（仅处理尚未归组的非内置技能）。 */
  function applyPrefixRescan(groups, skills) {
    const { owned } = flattenGroups(groups);
    const next = {};
    const report = [];
    for (const [id, group] of Object.entries(groups)) {
      const prefixes = group.prefixes ?? [];
      const current = [...(group.skills ?? [])];
      if (prefixes.length === 0) {
        next[id] = { title: group.title || id, prefixes, skills: current };
        report.push({ id, before: current.length, added: 0 });
        continue;
      }
      const additions = [];
      for (const sk of skills) {
        if (sk.isBuiltin || owned.has(sk.name) || SELF_PROTECTED_SKILLS.has(sk.name)) continue;
        if (prefixes.some((p) => sk.name.startsWith(p))) {
          additions.push(sk.name);
          owned.set(sk.name, id);
        }
      }
      const merged = [...new Set([...current, ...additions])].sort();
      next[id] = { title: group.title || id, prefixes, skills: merged };
      report.push({ id, before: current.length, added: additions.length });
    }
    return { groups: next, report };
  }

  /** 从 DSH 导入分组与来源表（只读 DSH 文件，写到 Antigravity 独立目录）。 */
  async function importFromDsh({ preserveExisting = false } = {}) {
    const dshGroupPath = join(dshHome, 'skill-groups.json');
    const dshSourcePath = join(dshHome, 'skill-sources.json');
    if (!existsSync(dshGroupPath)) {
      throw new Error(`未找到 DSH 分组配置 (${dshGroupPath})。若 DSH 安装在自定义目录，请设置环境变量 DSH_HOME。`);
    }
    const dshGroupsDoc = await readGroupFile(dshGroupPath);
    const dshSourcesDoc = await readSourceRegistry(dshSourcePath);

    let targetGroups = dshGroupsDoc.groups;
    let targetDefaults = dshGroupsDoc.defaults;

    if (preserveExisting && existsSync(groupFile)) {
      const cur = await readGroupFile(groupFile);
      targetGroups = { ...dshGroupsDoc.groups, ...cur.groups };
      for (const [id, dg] of Object.entries(dshGroupsDoc.groups)) {
        if (cur.groups[id]) {
          targetGroups[id] = {
            title: cur.groups[id].title || dg.title || id,
            prefixes: [...new Set([...(cur.groups[id].prefixes ?? []), ...(dg.prefixes ?? [])])],
            skills: [...new Set([...(cur.groups[id].skills ?? []), ...(dg.skills ?? [])])].sort(),
          };
        }
      }
      targetDefaults = normalizeDefaults(
        { enabled: [...(cur.defaults?.enabled ?? []), ...(dshGroupsDoc.defaults?.enabled ?? [])] },
        targetGroups
      );
    }

    const skills = await scanAllSkills(null);
    const rescanned = applyPrefixRescan(targetGroups, skills);
    targetGroups = rescanned.groups;
    targetDefaults = normalizeDefaults(targetDefaults, targetGroups);

    await writeJsonAtomic(groupFile, {
      version: FORMAT_VERSION,
      groups: targetGroups,
      defaults: targetDefaults,
    });

    if (Object.keys(dshSourcesDoc.sources).length > 0) {
      const curSources = await readSourceRegistry(sourceFile);
      const mergedSources = { ...dshSourcesDoc.sources, ...curSources.sources };
      await writeJsonAtomic(sourceFile, { version: FORMAT_VERSION, sources: mergedSources });
    }

    return {
      importedCount: Object.keys(targetGroups).length,
      rescanReport: rescanned.report,
      dshGroupPath,
    };
  }

  /** 确保首次启动已初始化（若无配置且存在 DSH 分组则自动导入）。 */
  async function ensureInitialized() {
    if (existsSync(groupFile)) return false;
    const dshGroupPath = join(dshHome, 'skill-groups.json');
    if (existsSync(dshGroupPath)) {
      await importFromDsh({ preserveExisting: false });
      return true;
    }
    const seed = {
      version: FORMAT_VERSION,
      groups: {
        'Unreal Engine': { title: 'Unreal Engine', prefixes: ['ue-', 'unreal-'], skills: [] },
        Godot: { title: 'Godot', prefixes: ['godot-'], skills: [] },
      },
      defaults: { enabled: [] },
    };
    const skills = await scanAllSkills(null);
    const rescanned = applyPrefixRescan(seed.groups, skills);
    // 仅保留本机实际命中技能的预设前缀组，避免新用户首次打开看到空组卡片
    const nonEmptySeed = {};
    for (const [id, g] of Object.entries(rescanned.groups)) {
      if ((g.skills ?? []).length > 0) nonEmptySeed[id] = g;
    }
    await writeJsonAtomic(groupFile, {
      version: FORMAT_VERSION,
      groups: nonEmptySeed,
      defaults: { enabled: [] },
    });
    return true;
  }

  /** 从本机 Antigravity Language Server 与 projects/<id>.json 自动识别会话与工作区 cwd。 */
  async function detectHostContext(explicit = {}) {
    const convId = typeof explicit.conversationId === 'string' ? explicit.conversationId.trim() : '';
    let resolvedConvId = convId;
    let resolvedCwd = typeof explicit.cwd === 'string' && explicit.cwd.trim() ? resolve(explicit.cwd.trim()) : null;
    let convTitle = '';
    let projectId = '';

    if (typeof options.detectHostContextFn === 'function') {
      const custom = await options.detectHostContextFn(explicit);
      return custom;
    }

    const lsAddr = options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '';
    const csrf = options.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    if (lsAddr && csrf) {
      try {
        const res = await fetch(`http://${lsAddr}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
          body: '{}',
          signal: AbortSignal.timeout(1800),
        });
        if (res.ok) {
          const data = await res.json();
          const map = data?.trajectorySummaries && typeof data.trajectorySummaries === 'object' ? data.trajectorySummaries : {};
          let picked = resolvedConvId && map[resolvedConvId] ? [resolvedConvId, map[resolvedConvId]] : null;
          if (!picked) {
            let bestScore = -1;
            for (const [id, entry] of Object.entries(map)) {
              if (!entry || entry.trajectoryMetadata?.parentConversationId) continue;
              const ts = Date.parse(entry.lastModifiedTime || '') || 0;
              const running = /RUNNING/i.test(String(entry.status || '')) ? 1e15 : 0;
              const score = running + ts;
              if (score > bestScore) {
                bestScore = score;
                picked = [id, entry];
              }
            }
          }
          if (picked) {
            resolvedConvId = picked[0];
            convTitle = String(picked[1]?.annotations?.title || picked[1]?.summary || '');
            projectId = String(picked[1]?.trajectoryMetadata?.projectId || '');
            if (!resolvedCwd && projectId && projectId !== 'outside-of-project') {
              resolvedCwd = await resolveWorkspaceFromProjectId(projectId);
            }
          }
        }
      } catch {
        // LS 暂不可用时静默回退到显式参数或全局模式
      }
    }

    if (resolvedCwd && isDirFollowLinks(resolvedCwd)) {
      await recordRecentWorkspace(resolvedCwd);
    } else if (resolvedCwd && !isDirFollowLinks(resolvedCwd)) {
      resolvedCwd = null;
    }

    return {
      conversationId: resolvedConvId || null,
      conversationTitle: convTitle || null,
      projectId: projectId || null,
      cwd: resolvedCwd,
      projectRoot: resolvedCwd ? findProjectRoot(resolvedCwd) : null,
    };
  }

  async function resolveWorkspaceFromProjectId(projectId) {
    const pFile = join(geminiConfigDir, 'projects', `${projectId}.json`);
    const doc = await readJsonSafe(pFile, null);
    if (!doc) return null;
    const urls = [];
    const resList = doc?.projectResources?.resources || doc?.project_resources?.resources || [];
    for (const r of resList) {
      if (r?.url) urls.push(r.url);
    }
    const envs = doc?.environments?.environments || [];
    for (const env of envs) {
      const er = env?.resources?.resources || [];
      for (const r of er) {
        if (r?.url) urls.push(r.url);
      }
    }
    for (const u of urls) {
      const local = fileUriToLocalPath(u);
      if (local && isDirFollowLinks(local)) return local;
    }
    return null;
  }

  async function recordRecentWorkspace(cwd) {
    const norm = findProjectRoot(cwd);
    const list = await readJsonSafe(recentWorkspacesFile, []);
    const next = [norm, ...(Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x !== norm && isDirFollowLinks(x)) : [])].slice(0, 10);
    await writeJsonAtomic(recentWorkspacesFile, next);
  }

  async function getRecentWorkspaces() {
    const list = await readJsonSafe(recentWorkspacesFile, []);
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && isDirFollowLinks(x)) : [];
  }

  /** 读取全局激活状态（支持全局默认 + 无工作区按 conversationId 记忆）。 */
  async function readGlobalState() {
    const doc = await readJsonSafe(globalStateFile, null);
    return {
      enabled: Array.isArray(doc?.enabled) ? doc.enabled.filter((x) => typeof x === 'string') : null,
      sessions: doc?.sessions && typeof doc.sessions === 'object' ? doc.sessions : {},
    };
  }

  async function writeGlobalState({ enabled, conversationId, saveAsGlobalDefault = false }) {
    const cur = await readGlobalState();
    const sorted = Array.isArray(enabled) ? [...new Set(enabled)].sort() : null;
    const next = {
      version: FORMAT_VERSION,
      enabled: (saveAsGlobalDefault || !conversationId) && sorted !== null ? sorted : cur.enabled,
      sessions: { ...cur.sessions },
      updatedAt: new Date().toISOString(),
    };
    if (conversationId && sorted !== null) {
      next.sessions[conversationId] = sorted;
    }
    await writeJsonAtomic(globalStateFile, next);
  }

  async function readWorkspaceActivation(projectRoot) {
    const file = join(projectRoot, '_agents', 'skill-groups.json');
    const parsed = await readJsonSafe(file, null);
    if (!parsed || !Array.isArray(parsed.enabled)) return undefined;
    return [...new Set(parsed.enabled.filter((x) => typeof x === 'string'))];
  }

  async function writeWorkspaceActivation(projectRoot, enabled) {
    const file = join(projectRoot, '_agents', 'skill-groups.json');
    await writeJsonAtomic(file, {
      version: FORMAT_VERSION,
      enabled: [...new Set(enabled)].sort(),
      updatedAt: new Date().toISOString(),
    });
  }

  async function readWorkspaceSessionMap(projectRoot) {
    const file = join(projectRoot, '_agents', 'skill-groups-sessions.json');
    const parsed = await readJsonSafe(file, null);
    return parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
  }

  async function writeWorkspaceSessionEntry(projectRoot, convId, enabled) {
    const file = join(projectRoot, '_agents', 'skill-groups-sessions.json');
    const map = await readWorkspaceSessionMap(projectRoot);
    map[convId] = [...new Set(enabled)].sort();
    await writeJsonAtomic(file, { version: FORMAT_VERSION, sessions: map, updatedAt: new Date().toISOString() });
  }

  /** 解析指定作用域下的有效启用组列表及落盘文件信息。 */
  async function resolveEffectiveScope({ cwd, conversationId, scopeMode = 'auto' } = {}, groups, defaults) {
    const hasWorkspace = Boolean(cwd && isDirFollowLinks(cwd));
    const useWorkspace = scopeMode === 'workspace' ? hasWorkspace : (scopeMode === 'global' ? false : hasWorkspace);

    if (useWorkspace) {
      const projectRoot = findProjectRoot(cwd);
      const sessionMap = conversationId ? await readWorkspaceSessionMap(projectRoot) : {};
      const sessionPicked = conversationId && Array.isArray(sessionMap[conversationId])
        ? normalizeDefaults({ enabled: sessionMap[conversationId] }, groups).enabled
        : undefined;
      const wsPicked = await readWorkspaceActivation(projectRoot);
      const wsNormalized = wsPicked !== undefined ? normalizeDefaults({ enabled: wsPicked }, groups).enabled : undefined;
      const enabled = sessionPicked ?? wsNormalized ?? defaults.enabled;
      return {
        scope: 'workspace',
        projectRoot,
        stubDir: join(projectRoot, '_agents', 'skills'),
        enabled,
        fromDefaults: sessionPicked === undefined && wsNormalized === undefined,
        fromSession: sessionPicked !== undefined,
        isGlobalManagedRoot: false,
      };
    }

    const gState = await readGlobalState();
    const sessionPicked = conversationId && Array.isArray(gState.sessions[conversationId])
      ? normalizeDefaults({ enabled: gState.sessions[conversationId] }, groups).enabled
      : undefined;
    const globalPicked = Array.isArray(gState.enabled)
      ? normalizeDefaults({ enabled: gState.enabled }, groups).enabled
      : undefined;
    const enabled = sessionPicked ?? globalPicked ?? defaults.enabled;
    return {
      scope: 'global',
      projectRoot: null,
      stubDir: geminiSkillsDir,
      enabled,
      fromDefaults: sessionPicked === undefined && globalPicked === undefined,
      fromSession: sessionPicked !== undefined,
      isGlobalManagedRoot: true,
    };
  }

  /** 安全迁移目录（优先 rename，跨盘则复制后删源）。 */
  async function moveDirSafe(src, dst) {
    await mkdir(dirname(dst), { recursive: true });
    try {
      await rename(src, dst);
    } catch {
      await cp(src, dst, { recursive: true, force: true });
      await rm(src, { recursive: true, force: true });
    }
  }

  /**
   * 对齐目标 stubDir 下的遮蔽占位文件（全局模式附带 stash/ 保护）。
   */
  async function syncStubsForScope({ stubDir, owners, isGlobalManagedRoot }) {
    const created = [];
    const updated = [];
    const removed = [];
    const stashed = [];
    const restored = [];
    const conflicts = [];

    await mkdir(stubDir, { recursive: true });

    // 1. 写入或更新需要隐藏的技能占位
    for (const [name, info] of owners) {
      // 检查是否同根目录已有真实技能（非水印、非链接）
      const directDir = join(stubDir, name);
      const directSkillMd = join(directDir, 'SKILL.md');
      if (existsSync(directSkillMd) && !isLinkNode(directDir)) {
        const directText = await readFile(directSkillMd, 'utf8').catch(() => '');
        if (!directText.includes(STUB_MARKER)) {
          if (isGlobalManagedRoot) {
            const stashTarget = join(stashDir, name);
            if (!existsSync(stashTarget)) {
              await moveDirSafe(directDir, stashTarget);
              stashed.push(name);
            } else {
              conflicts.push(name);
              continue;
            }
          } else {
            // 工作区下用户自己放的同名真实 skill 一律不动
            conflicts.push(name);
            continue;
          }
        }
      }

      const hiddenDir = join(stubDir, stubDirName(name));
      const hiddenFile = join(hiddenDir, 'SKILL.md');
      const wanted = stubText({ name, group: info.group, title: info.title });
      let current;
      try {
        current = await readFile(hiddenFile, 'utf8');
      } catch {
        current = undefined;
      }
      if (current === undefined) {
        await mkdir(hiddenDir, { recursive: true });
        await writeFile(hiddenFile, wanted, 'utf8');
        created.push(name);
        continue;
      }
      if (!current.includes(STUB_MARKER)) {
        conflicts.push(name);
        continue;
      }
      if (current !== wanted) {
        await writeFile(hiddenFile, wanted, 'utf8');
        updated.push(name);
      }
    }

    // 2. 清理不再需要隐藏的水印占位
    let entries = [];
    try {
      entries = await readdir(stubDir);
    } catch {
      entries = [];
    }
    for (const entryName of entries) {
      if (!entryName.startsWith('_hidden-')) continue;
      const name = entryName.slice('_hidden-'.length);
      if (owners.has(name)) continue;
      const entryDir = join(stubDir, entryName);
      if (!isDirFollowLinks(entryDir)) continue;
      const file = join(entryDir, 'SKILL.md');
      let current;
      try {
        current = await readFile(file, 'utf8');
      } catch {
        current = undefined;
      }
      if (current !== undefined && !current.includes(STUB_MARKER)) {
        conflicts.push(name);
        continue;
      }
      await rm(entryDir, { recursive: true, force: true });
      removed.push(name);
    }

    // 3. 全局模式下，把已恢复启用的暂存真实技能移回 ~/.gemini/config/skills/<name>
    if (isGlobalManagedRoot && isDirFollowLinks(stashDir)) {
      let stashedNames = [];
      try {
        stashedNames = await readdir(stashDir);
      } catch {
        stashedNames = [];
      }
      for (const name of stashedNames) {
        if (owners.has(name)) continue;
        const src = join(stashDir, name);
        const dst = join(stubDir, name);
        if (!existsSync(dst)) {
          await moveDirSafe(src, dst);
          restored.push(name);
        }
      }
    }

    return { created, updated, removed, stashed, restored, conflicts };
  }

  /** 统计占位个数。 */
  async function countStubs(stubDir) {
    try {
      const entries = await readdir(stubDir);
      let count = 0;
      for (const name of entries) {
        if (!name.startsWith('_hidden-')) continue;
        const file = join(stubDir, name, 'SKILL.md');
        if (existsSync(file)) count += 1;
      }
      return count;
    } catch {
      return 0;
    }
  }

  /** 构建前端快捷面板所需的当前状态。 */
  async function getState(reqCtx = {}) {
    await ensureInitialized();
    const host = await detectHostContext(reqCtx);
    const { groups, defaults } = await readGroupFile(groupFile);
    const scopeInfo = await resolveEffectiveScope(
      { cwd: host.cwd, conversationId: host.conversationId, scopeMode: reqCtx.scopeMode || 'auto' },
      groups,
      defaults
    );
    const skills = await scanAllSkills(host.cwd);
    const skillMap = new Map(skills.map((s) => [s.name, s]));
    const enabledSet = new Set(scopeInfo.enabled);

    let savedTokens = 0;
    let expectStubs = 0;
    let shadowedByGlobalCount = 0;

    // 统计全局已隐藏列表（供工作区提示是否被全局占位遮蔽）
    const globalStubsSet = new Set();
    try {
      for (const e of await readdir(geminiSkillsDir)) {
        if (e.startsWith('_hidden-')) globalStubsSet.add(e.slice('_hidden-'.length));
      }
    } catch {
      // ignore
    }

    const groupRows = [];
    for (const id of Object.keys(groups).sort()) {
      const g = groups[id];
      const members = g.skills ?? [];
      let available = 0;
      let groupTokens = 0;
      for (const skName of members) {
        const sk = skillMap.get(skName);
        if (sk) {
          available += 1;
          groupTokens += sk.tokens;
        }
      }
      const enabled = enabledSet.has(id);
      if (!enabled) {
        expectStubs += available;
        savedTokens += groupTokens;
      } else if (scopeInfo.scope === 'workspace') {
        for (const skName of members) {
          if (globalStubsSet.has(skName)) shadowedByGlobalCount += 1;
        }
      }
      groupRows.push({
        id,
        title: g.title || id,
        enabled,
        isDefault: defaults.enabled.includes(id),
        members: members.length,
        available,
        tokens: groupTokens,
        prefixes: g.prefixes ?? [],
        skills: members,
      });
    }

    const { owned, duplicates } = flattenGroups(groups);
    const ungroupedCount = skills.filter((s) => !owned.has(s.name) && !s.isBuiltin).length;
    const stubCount = await countStubs(scopeInfo.stubDir);

    return {
      ok: true,
      scope: scopeInfo.scope,
      scopeMode: reqCtx.scopeMode || 'auto',
      cwd: host.cwd,
      projectRoot: scopeInfo.projectRoot,
      conversationId: host.conversationId,
      conversationTitle: host.conversationTitle,
      fromDefaults: scopeInfo.fromDefaults,
      fromSession: scopeInfo.fromSession,
      stubDir: scopeInfo.stubDir,
      groupFile,
      synced: stubCount === expectStubs,
      stubCount,
      expectStubs,
      savedTokens,
      shadowedByGlobalCount,
      ungroupedCount,
      totalSkillsCount: skills.length,
      defaults: defaults.enabled,
      groups: groupRows,
      duplicates,
      recentWorkspaces: await getRecentWorkspaces(),
    };
  }

  /** 对齐当前作用域的占位文件。 */
  async function syncCurrentScope(reqCtx = {}) {
    await ensureInitialized();
    const host = await detectHostContext(reqCtx);
    const { groups, defaults } = await readGroupFile(groupFile);
    const scopeInfo = await resolveEffectiveScope(
      { cwd: host.cwd, conversationId: host.conversationId, scopeMode: reqCtx.scopeMode || 'auto' },
      groups,
      defaults
    );
    const skills = await scanAllSkills(host.cwd);
    const presentSet = new Set(skills.filter((s) => !s.isBuiltin).map((s) => s.name));
    const owners = new Map();
    for (const entry of inactiveMembers(groups, scopeInfo.enabled)) {
      if (!presentSet.has(entry.name)) continue;
      owners.set(entry.name, { group: entry.group, title: groups[entry.group]?.title ?? entry.group });
    }
    const actions = await syncStubsForScope({
      stubDir: scopeInfo.stubDir,
      owners,
      isGlobalManagedRoot: scopeInfo.isGlobalManagedRoot,
    });
    return { actions, state: await getState(reqCtx) };
  }

  /** 设置当前作用域启用的组并立即同步占位。 */
  async function setEnabledGroups({ enabled, cwd, conversationId, scopeMode = 'auto', persistAsWorkspaceDefault = false } = {}) {
    await ensureInitialized();
    if (!Array.isArray(enabled) || !enabled.every((id) => typeof id === 'string')) {
      throw new Error('enabled 必须是字符串数组');
    }
    const { groups } = await readGroupFile(groupFile);
    const unknown = enabled.filter((id) => groups[id] === undefined);
    if (unknown.length > 0) {
      throw new Error(`存在未知分组: ${unknown.join(', ')}`);
    }
    const host = await detectHostContext({ cwd, conversationId });
    const hasWorkspace = Boolean(host.cwd && isDirFollowLinks(host.cwd));
    const useWorkspace = scopeMode === 'workspace' ? hasWorkspace : (scopeMode === 'global' ? false : hasWorkspace);

    if (useWorkspace) {
      const projectRoot = findProjectRoot(host.cwd);
      if (persistAsWorkspaceDefault || !host.conversationId) {
        await writeWorkspaceActivation(projectRoot, enabled);
      }
      if (host.conversationId && !persistAsWorkspaceDefault) {
        await writeWorkspaceSessionEntry(projectRoot, host.conversationId, enabled);
      }
    } else {
      await writeGlobalState({
        enabled,
        conversationId: host.conversationId || undefined,
        saveAsGlobalDefault: persistAsWorkspaceDefault,
      });
    }

    return await syncCurrentScope({ cwd: host.cwd, conversationId: host.conversationId, scopeMode });
  }

  /** 在全局侧释放指定组（用于工作区启用了被全局隐藏的组时一键放行）。 */
  async function unhideInGlobal(groupIds = []) {
    await ensureInitialized();
    const { groups, defaults } = await readGroupFile(groupFile);
    const gState = await readGlobalState();
    const base = Array.isArray(gState.enabled) ? gState.enabled : defaults.enabled;
    const merged = [...new Set([...base, ...groupIds.filter((id) => groups[id] !== undefined)])];
    await writeGlobalState({ enabled: merged });
    return await syncCurrentScope({ scopeMode: 'global' });
  }

  /** 构建完整管理页所需的数据。 */
  async function getCatalog(reqCtx = {}) {
    await ensureInitialized();
    const state = await getState(reqCtx);
    const { groups, defaults } = await readGroupFile(groupFile);
    const registry = await readSourceRegistry(sourceFile);
    const lockMap = await readSkillLockMap(state.cwd);
    const skills = await scanAllSkills(state.cwd);
    const { owned } = flattenGroups(groups);

    const decorated = skills.map((sk) => ({
      name: sk.name,
      description: sk.description,
      scope: sk.scope,
      isBuiltin: sk.isBuiltin,
      pluginName: sk.pluginName,
      tokens: sk.tokens,
      group: owned.get(sk.name) ?? null,
      source: resolveSource(sk, registry, lockMap),
    }));

    const ungrouped = decorated.filter((s) => !s.group && !s.isBuiltin).map((s) => s.name);
    return {
      ...state,
      sourceFile,
      skills: decorated,
      ungrouped,
      defaults: defaults.enabled,
    };
  }

  /** 保存分组定义与默认启用名单（支持组重命名联动）。 */
  async function saveGroupsDoc({ groups: rawGroups, defaults: rawDefaults, renamedFromTo, cwd, conversationId, scopeMode = 'auto' } = {}) {
    await ensureInitialized();
    const norm = normalizeGroups(rawGroups);
    if (!norm.ok) throw new Error(norm.error);
    const prev = await readGroupFile(groupFile);
    const defaults = rawDefaults === undefined
      ? normalizeDefaults(prev.defaults, norm.groups)
      : normalizeDefaults(rawDefaults, norm.groups);

    // 保留 title
    const groupsOut = {};
    for (const [id, val] of Object.entries(norm.groups)) {
      groupsOut[id] = { title: id, prefixes: val.prefixes, skills: val.skills };
    }

    await writeJsonAtomic(groupFile, {
      version: FORMAT_VERSION,
      groups: groupsOut,
      defaults,
    });

    // 如发生改名，同步更新当前全局/工作区已保存的激活名称
    if (renamedFromTo && renamedFromTo.from && renamedFromTo.to) {
      const { from, to } = renamedFromTo;
      const gState = await readGlobalState();
      if (Array.isArray(gState.enabled) && gState.enabled.includes(from)) {
        await writeGlobalState({ enabled: gState.enabled.map((x) => (x === from ? to : x)) });
      }
      if (cwd && isDirFollowLinks(cwd)) {
        const projRoot = findProjectRoot(cwd);
        const ws = await readWorkspaceActivation(projRoot);
        if (ws && ws.includes(from)) {
          await writeWorkspaceActivation(projRoot, ws.map((x) => (x === from ? to : x)));
        }
      }
    }

    const synced = await syncCurrentScope({ cwd, conversationId, scopeMode });
    return { ...(await getCatalog({ cwd, conversationId, scopeMode })), actions: synced.actions };
  }

  /** 自动分组动作：前缀族 / 按来源 / 按前缀收编 / 从 DSH 导入。 */
  async function runAutoGroup({ mode, cwd, conversationId, scopeMode = 'auto' } = {}) {
    await ensureInitialized();
    if (mode === 'import-dsh') {
      const info = await importFromDsh({ preserveExisting: true });
      const synced = await syncCurrentScope({ cwd, conversationId, scopeMode });
      return { ...(await getCatalog({ cwd, conversationId, scopeMode })), report: info, actions: synced.actions };
    }

    const cur = await readGroupFile(groupFile);
    const skills = await scanAllSkills(cwd);
    let nextGroups = { ...cur.groups };
    let report = {};

    if (mode === 'rescan-prefixes') {
      const res = applyPrefixRescan(nextGroups, skills);
      nextGroups = res.groups;
      report = { rescan: res.report };
    } else if (mode === 'prefix-family') {
      const { owned } = flattenGroups(nextGroups);
      const buckets = new Map();
      for (const sk of skills) {
        if (sk.isBuiltin || owned.has(sk.name) || SELF_PROTECTED_SKILLS.has(sk.name)) continue;
        const idx = sk.name.indexOf('-');
        if (idx < 3) continue;
        const fam = sk.name.slice(0, idx);
        const arr = buckets.get(fam) ?? [];
        arr.push(sk.name);
        buckets.set(fam, arr);
      }
      let created = 0;
      let added = 0;
      for (const [fam, list] of buckets) {
        const groupTitle = fam.charAt(0).toUpperCase() + fam.slice(1);
        const existingKey = Object.keys(nextGroups).find((k) => k.toLowerCase() === fam.toLowerCase());
        if (existingKey) {
          const merged = [...new Set([...(nextGroups[existingKey].skills ?? []), ...list])].sort();
          added += merged.length - (nextGroups[existingKey].skills ?? []).length;
          nextGroups[existingKey] = { ...nextGroups[existingKey], skills: merged };
        } else if (list.length >= 2) {
          nextGroups[groupTitle] = { title: groupTitle, prefixes: [`${fam}-`], skills: [...list].sort() };
          created += 1;
          added += list.length;
        }
      }
      report = { created, added };
    } else if (mode === 'source') {
      const registry = await readSourceRegistry(sourceFile);
      const lockMap = await readSkillLockMap(cwd);
      const { owned } = flattenGroups(nextGroups);
      const buckets = new Map();
      for (const sk of skills) {
        if (sk.isBuiltin || owned.has(sk.name) || SELF_PROTECTED_SKILLS.has(sk.name)) continue;
        const src = resolveSource(sk, registry, lockMap);
        if (!src) continue;
        const label = src.label;
        const arr = buckets.get(label) ?? [];
        arr.push(sk.name);
        buckets.set(label, arr);
      }
      let created = 0;
      let added = 0;
      for (const [label, list] of buckets) {
        if (nextGroups[label]) {
          const merged = [...new Set([...(nextGroups[label].skills ?? []), ...list])].sort();
          added += merged.length - (nextGroups[label].skills ?? []).length;
          nextGroups[label] = { ...nextGroups[label], skills: merged };
        } else if (list.length >= 1) {
          nextGroups[label] = { title: label, prefixes: [], skills: [...list].sort() };
          created += 1;
          added += list.length;
        }
      }
      report = { created, added };
    } else {
      throw new Error(`不支持的自动分组模式: ${mode}`);
    }

    await writeJsonAtomic(groupFile, {
      version: FORMAT_VERSION,
      groups: nextGroups,
      defaults: cur.defaults,
    });
    const synced = await syncCurrentScope({ cwd, conversationId, scopeMode });
    return { ...(await getCatalog({ cwd, conversationId, scopeMode })), report, actions: synced.actions };
  }

  /**
   * 规划智能自动分组预览（不落盘）：
   * 先对同包/同库技能零额度聚拢（优先并入同源已有组），其余单技能与散装 skill 调用 Hydrogen 语义分组。
   */
  async function planSmartAutoGroup(reqCtx = {}) {
    await ensureInitialized();
    const host = await detectHostContext(reqCtx);
    const { groups } = await readGroupFile(groupFile);
    const registry = await readSourceRegistry(sourceFile);
    const lockMap = await readSkillLockMap(host.cwd);
    const skills = await scanAllSkills(host.cwd);
    const { owned } = flattenGroups(groups);

    const allWithOrigin = skills.map((sk) => ({
      ...sk,
      origin: resolveSource(sk, registry, lockMap),
    }));
    const protectedSkipped = allWithOrigin
      .filter((sk) => !sk.isBuiltin && !owned.has(sk.name) && SELF_PROTECTED_SKILLS.has(sk.name))
      .map((sk) => sk.name);
    const pendingSkills = allWithOrigin.filter(
      (sk) => !sk.isBuiltin && !owned.has(sk.name) && !SELF_PROTECTED_SKILLS.has(sk.name)
    );
    const existingGroups = Object.entries(groups)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, g]) => ({ id, title: g.title || id, skills: g.skills ?? [] }));

    const activeClassifier = llmClassifyFn || (async ({ skills: aiSkills, existingGroups: ctxGroups }) => {
      return await callHydrogenClassifier({
        skills: aiSkills,
        existingGroups: ctxGroups,
        lsAddress: options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '',
        csrfToken: options.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '',
        appDataDir,
        model: reqCtx.model || defaultSmartModel,
      });
    });

    const plan = await buildSmartGroupPlan({
      pendingSkills,
      allSkills: allWithOrigin,
      existingGroups,
      isValidGroupName,
      llmClassifyFn: activeClassifier,
    });

    return {
      ok: true,
      ...plan,
      protectedSkipped,
    };
  }

  /** 将预览确认后的智能分组方案写入配置（新建组在当前作用域自动启用，全局 defaults 不变）。 */
  async function applySmartAutoGroup({ proposals, cwd, conversationId, scopeMode = 'auto' } = {}) {
    await ensureInitialized();
    if (!Array.isArray(proposals)) {
      throw new Error('proposals 必须是数组');
    }
    const host = await detectHostContext({ cwd, conversationId });
    const { groups: curGroups, defaults: curDefaults } = await readGroupFile(groupFile);
    const skills = await scanAllSkills(host.cwd);
    const validSkillNames = new Set(skills.filter((s) => !s.isBuiltin).map((s) => s.name));

    const nextGroups = {};
    for (const [id, g] of Object.entries(curGroups)) {
      nextGroups[id] = { title: g.title || id, prefixes: [...(g.prefixes ?? [])], skills: [...(g.skills ?? [])] };
    }

    const createdGroups = [];
    let assignedCount = 0;

    for (const item of proposals) {
      if (!item || typeof item !== 'object') continue;
      const gName = String(item.targetGroup || '').trim();
      if (!isValidGroupName(gName)) {
        throw new Error(`组名「${gName}」不可用（不能为空、不超过 ${GROUP_NAME_MAX} 字、不能为 default 或含控制字符）`);
      }
      const memberList = Array.isArray(item.skills) ? item.skills : [];
      const cleanMembers = [...new Set(
        memberList
          .map((m) => (typeof m === 'string' ? m.trim() : typeof m?.name === 'string' ? m.name.trim() : ''))
          .filter((name) => name !== '' && validSkillNames.has(name))
      )];
      if (cleanMembers.length === 0) continue;

      // 防止同一 skill 在多个组重复出现
      const moveSet = new Set(cleanMembers);
      for (const [id, g] of Object.entries(nextGroups)) {
        if (id !== gName) {
          g.skills = g.skills.filter((s) => !moveSet.has(s));
        }
      }

      if (!nextGroups[gName]) {
        nextGroups[gName] = { title: gName, prefixes: [], skills: [] };
        createdGroups.push(gName);
      }
      const prevLen = nextGroups[gName].skills.length;
      const merged = [...new Set([...nextGroups[gName].skills, ...cleanMembers])].sort();
      assignedCount += Math.max(0, merged.length - prevLen);
      nextGroups[gName].skills = merged;
    }

    await writeJsonAtomic(groupFile, {
      version: FORMAT_VERSION,
      groups: nextGroups,
      defaults: curDefaults,
    });

    if (createdGroups.length > 0) {
      const scopeInfo = await resolveEffectiveScope(
        { cwd: host.cwd, conversationId: host.conversationId, scopeMode },
        nextGroups,
        curDefaults
      );
      const nextEnabled = [...new Set([...scopeInfo.enabled, ...createdGroups])];
      await setEnabledGroups({
        enabled: nextEnabled,
        cwd: host.cwd,
        conversationId: host.conversationId,
        scopeMode,
        persistAsWorkspaceDefault: false,
      });
    } else {
      await syncCurrentScope({ cwd: host.cwd, conversationId: host.conversationId, scopeMode });
    }

    return {
      ...(await getCatalog({ cwd: host.cwd, conversationId: host.conversationId, scopeMode })),
      applied: {
        createdGroups,
        assignedCount,
      },
    };
  }

  return {
    paths: {
      homeDir,
      geminiConfigDir,
      geminiSkillsDir,
      agentsSkillsDir,
      dshHome,
      dataDir,
      groupFile,
      sourceFile,
      globalStateFile,
      stashDir,
    },
    ensureInitialized,
    importFromDsh,
    scanAllSkills,
    detectHostContext,
    getState,
    syncCurrentScope,
    setEnabledGroups,
    unhideInGlobal,
    getCatalog,
    saveGroupsDoc,
    runAutoGroup,
    planSmartAutoGroup,
    applySmartAutoGroup,
  };
}
