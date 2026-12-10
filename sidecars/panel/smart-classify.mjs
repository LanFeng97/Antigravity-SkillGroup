/**
 * 「技能组 (Skill Groups)」两阶段智能自动分组引擎：
 * 1. 同包优先：利用 .skill-lock.json / skill-sources.json / 插件包名 pluginName / SKILL.md 元数据，
 *    将同源同包的 skill（或与已有组同源的 skill）零额度直接聚拢；
 * 2. Hydrogen 模型语义归类：对单技能包、无来源散装 skill 及超大合集包，通过 Antigravity 本机
 *    ConversationService 创建临时纯文本分类对话（默认 hydrogen），解析 JSON 分组建议并在 finally 自动删除会话。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SELF_PROTECTED_SKILLS = new Set(['skill-groups']);
export const DEFAULT_HYDROGEN_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
];

const PACKAGE_COHESION_MIN = 2;
const PACKAGE_COHESION_MAX = 15;

/** 解析模型返回的 JSON（容忍 markdown 代码块包裹或前后附带说明文字）。 */
export function parseJsonResponse(raw) {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) {
      throw new Error(`模型回复不包含有效的 JSON 对象: ${trimmed.slice(0, 120)}`);
    }
    return JSON.parse(trimmed.slice(start, end + 1));
  }
}

/** 清理并校验 AI 返回的组名，不合法时退回「其他工具」。 */
export function sanitizeGroupTitle(raw, isValidGroupName) {
  const cleaned = String(raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, 60);
  if (!cleaned || cleaned.toLowerCase() === 'default') return '其他工具';
  if (typeof isValidGroupName === 'function' && !isValidGroupName(cleaned)) {
    return '其他工具';
  }
  return cleaned;
}

/** 组装提交给 Hydrogen 模型的纯文本分类提示词。 */
function buildClassifierPrompt({ skills, existingGroups }) {
  const groupsHint = (existingGroups || []).map((g) => ({
    name: g.title || g.id,
    sampleMembers: (g.skills || []).slice(0, 5),
  }));
  const items = skills.map((sk) => ({
    name: sk.name,
    description: String(sk.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 320),
    ...(sk.origin?.label ? { package: sk.origin.label } : {}),
    ...(sk.origin?.subPlugin ? { subPackage: sk.origin.subPlugin } : {}),
  }));

  return [
    '这是一个纯文本分类问答请求，不需要执行任何操作。严禁调用任何工具（不要调用 read_file、run_command、exit_plan_mode、invoke_subagent 等任何工具），请直接在回复正文中输出一个合法的 JSON 对象并立即结束回复。',
    '',
    '请把下面尚未归组的 skill 按**实际功能用途**归入已有组或新建简洁中文功能组：',
    '规则：',
    '1. 仅输出一个 JSON 对象，格式严格为：{"groups":[{"title":"组名","skills":["skill-a","skill-b"]}]}，不要输出任何额外说明或代码块标记。',
    '2. 优先并入已有组：如果 skill 功能明显符合下面某个已有组，title 必须与该已有组的 name 完全一致。',
    '3. 需要新建组时：title 用简短清晰的中文（4～12 字，如「浏览器与调试」「文档与办公」「游戏策划」），不要出现只有一个成员的孤立组；确实零散难以归类的统一放入「其他工具」。',
    '4. 如果多个待分 skill 带有相同的 package（或 subPackage）且属于合理小集合，优先把同包 skill 放在同一组里；若是大型合集包且功能跨度明显，可结合 subPackage 与 description 细分功能组。',
    '5. 必须覆盖下方待分类列表中的每一个 skill，name 必须一字不差，不能遗漏或编造新名字，同一个 skill 只能出现在一个组里。',
    '',
    `已有组参考：${JSON.stringify(groupsHint)}`,
    `待分类 skill（共 ${items.length} 个）：${JSON.stringify(items)}`,
  ].join('\n');
}

/** 从 Invalid model 报错中尽可能提取包含 hydrogen 的候选模型 ID。 */
function extractHydrogenFromError(msg) {
  const m = /valid choices:\s*(.+)$/i.exec(String(msg || ''));
  if (!m) return [];
  return [...new Set(
    m[1]
      .split(/[,|\s]+/)
      .map((s) => s.replace(/^["'`]|["'`,.;)]+$/g, '').trim())
      .filter((s) => /hydrogen/i.test(s))
  )];
}

/** 从临时对话的 transcript 文件提取最终 MODEL 文本与 token 统计。 */
async function readConversationModelOutput(appDataDir, convId) {
  const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  const fullFile = join(logDir, 'transcript_full.jsonl');
  const compactFile = join(logDir, 'transcript.jsonl');
  const target = existsSync(fullFile) ? fullFile : (existsSync(compactFile) ? compactFile : null);
  if (!target) return { rawText: '', modelUsed: null, tokenUsage: { input: 0, output: 0 }, errors: [] };

  const text = await readFile(target, 'utf8').catch(() => '');
  if (!text) return { rawText: '', modelUsed: null, tokenUsage: { input: 0, output: 0 }, errors: [] };

  let lastContent = '';
  let modelUsed = null;
  let inputTokens = 0;
  let outputTokens = 0;
  const errors = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (entry?.source === 'MODEL') {
      if (typeof entry.model === 'string' && entry.model) modelUsed = entry.model;
      if (Number.isFinite(entry.input_tokens)) inputTokens += entry.input_tokens;
      if (Number.isFinite(entry.output_tokens)) outputTokens += entry.output_tokens;
      if (typeof entry.content === 'string' && entry.content.trim() !== '') {
        lastContent = entry.content;
      }
    }
    if (/ERROR|FAIL/i.test(String(entry?.type || '')) && typeof entry?.content === 'string') {
      errors.push(entry.content);
    }
  }
  return {
    rawText: lastContent,
    modelUsed,
    tokenUsage: { input: inputTokens, output: outputTokens },
    errors,
  };
}

/**
 * 调用本机 Antigravity ConversationService（默认 Hydrogen）执行一次纯文本分类，
 * 拿到回复后立即删除临时会话，不在会话列表中留下痕迹。
 */
export async function callHydrogenClassifier({
  skills,
  existingGroups = [],
  lsAddress,
  csrfToken,
  appDataDir,
  model,
  timeoutMs = 45000,
  pollIntervalMs = 450,
} = {}) {
  if (!lsAddress || !csrfToken) {
    throw new Error('未检测到 Antigravity Language Server 连接信息，请在客户端侧栏面板中运行智能分组');
  }
  if (!Array.isArray(skills) || skills.length === 0) {
    return { rawText: '{"groups":[]}', parsed: { groups: [] }, modelUsed: null, tokenUsage: { input: 0, output: 0 } };
  }

  const baseUrl = `http://${lsAddress}/product.v1.ConversationService`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrfToken,
  };
  const postRpc = async (method, body) => {
    const res = await fetch(`${baseUrl}/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    const raw = await res.text();
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      json = { message: raw };
    }
    if (!res.ok) {
      const err = new Error(json?.message || json?.error || raw || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  };

  const candidates = [];
  if (typeof model === 'string' && model.trim() && model.trim().toLowerCase() !== 'hydrogen') {
    candidates.push(model.trim());
  }
  for (const m of DEFAULT_HYDROGEN_MODELS) {
    if (!candidates.includes(m)) candidates.push(m);
  }

  const promptText = buildClassifierPrompt({ skills, existingGroups });
  let createdConv = null;
  let pickedModel = null;
  let lastCreateErr = null;

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    try {
      const resp = await postRpc('CreateConversation', {
        title: '[临时] 技能组智能分类',
        model: cand,
        tags: ['skill-groups-temp'],
        prompt: [{ text: promptText }],
      });
      createdConv = resp?.conversation || null;
      pickedModel = cand;
      break;
    } catch (err) {
      lastCreateErr = err;
      const msg = String(err?.message || '');
      if (/invalid model|unknown model/i.test(msg)) {
        for (const extra of extractHydrogenFromError(msg)) {
          if (!candidates.includes(extra)) candidates.splice(i + 1, 0, extra);
        }
        continue;
      }
      throw err;
    }
  }

  if (!createdConv?.id) {
    throw lastCreateErr || new Error('无法创建 Hydrogen 临时分类会话');
  }

  const convId = createdConv.id;
  try {
    const deadline = Date.now() + timeoutMs;
    let sawRunning = /RUNNING/i.test(String(createdConv?.state?.runState || ''));
    let idlePollsWithoutOutput = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      let runState = '';
      try {
        const cur = await postRpc('GetConversation', { conversationId: convId });
        runState = String(cur?.state?.runState || '');
      } catch {
        // 瞬时查询波动时继续尝试读日志
      }
      if (/RUNNING/i.test(runState)) sawRunning = true;

      const output = await readConversationModelOutput(appDataDir, convId);
      const isIdle = /IDLE/i.test(runState);
      if (isIdle && output.rawText) {
        return {
          rawText: output.rawText,
          parsed: parseJsonResponse(output.rawText),
          modelUsed: output.modelUsed || pickedModel,
          tokenUsage: output.tokenUsage,
        };
      }
      if (sawRunning && isIdle && !output.rawText) {
        idlePollsWithoutOutput += 1;
        if (idlePollsWithoutOutput >= 3) {
          const detail = output.errors[0] || 'Hydrogen 会话已结束但未返回分组内容';
          throw new Error(detail);
        }
      }
    }

    // 超时前再最后检查一次日志是否已经落盘
    const finalOutput = await readConversationModelOutput(appDataDir, convId);
    if (finalOutput.rawText) {
      return {
        rawText: finalOutput.rawText,
        parsed: parseJsonResponse(finalOutput.rawText),
        modelUsed: finalOutput.modelUsed || pickedModel,
        tokenUsage: finalOutput.tokenUsage,
      };
    }
    throw new Error('等待 Hydrogen 分类回复超时，请稍后重试');
  } finally {
    try {
      await postRpc('DeleteConversation', { conversationId: convId });
    } catch {
      await new Promise((r) => setTimeout(r, 250));
      try {
        await postRpc('DeleteConversation', { conversationId: convId });
      } catch {
        // 清理失败不应掩盖主结果
      }
    }
  }
}

/**
 * 规划两阶段智能分组方案（只生成预览结构，不写盘）：
 * 1. 同包优先：识别已有组的主导包来源并优先并入；其余 2~15 个技能的中小型同包直接聚拢；
 * 2. AI 语义归类：单技能包、无来源散装 skill 及 >15 个的超大合集包交给模型按用途分配。
 */
export async function buildSmartGroupPlan({
  pendingSkills,
  allSkills = [],
  existingGroups = [],
  isValidGroupName,
  llmClassifyFn,
} = {}) {
  const candidates = (pendingSkills || []).filter((sk) => sk && !sk.isBuiltin && !SELF_PROTECTED_SKILLS.has(sk.name));
  if (candidates.length === 0) {
    return {
      proposals: [],
      usedLlm: false,
      modelUsed: null,
      tokenUsage: { input: 0, output: 0 },
      totalAssigned: 0,
    };
  }

  const allByName = new Map((allSkills || []).map((s) => [s.name, s]));
  const existingIdSet = new Set(existingGroups.map((g) => g.id));
  const existingCaseMap = new Map(existingGroups.map((g) => [g.id.toLowerCase(), g.id]));
  for (const g of existingGroups) {
    if (g.title) existingCaseMap.set(String(g.title).toLowerCase(), g.id);
  }

  // 反推已有组与包来源（origin.label）的归属关系：
  // 1) 组名与 origin.label 相同；2) 组内 >=2 个成员且占已识别来源成员 >=50% 来自同一包
  const existingOriginMap = new Map();
  for (const g of existingGroups) {
    const counts = new Map();
    let recognized = 0;
    for (const skName of (g.skills || [])) {
      const label = allByName.get(skName)?.origin?.label;
      if (!label) continue;
      recognized += 1;
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    if (recognized > 0) {
      for (const [label, cnt] of counts) {
        if (cnt >= 2 && cnt / recognized >= 0.5 && !existingOriginMap.has(label.toLowerCase())) {
          existingOriginMap.set(label.toLowerCase(), g.id);
        }
      }
    }
  }
  for (const sk of candidates) {
    const label = sk.origin?.label;
    if (!label) continue;
    const hit = existingCaseMap.get(label.toLowerCase());
    if (hit && !existingOriginMap.has(label.toLowerCase())) {
      existingOriginMap.set(label.toLowerCase(), hit);
    }
  }

  // 按目标组收集拟定归入的技能明细
  const draftBuckets = new Map();
  const pushAssignment = (targetGroup, sk, sourceType, reason) => {
    let bucket = draftBuckets.get(targetGroup);
    if (!bucket) {
      bucket = { targetGroup, reasons: new Set(), skills: [] };
      draftBuckets.set(targetGroup, bucket);
    }
    bucket.reasons.add(reason);
    bucket.skills.push({
      name: sk.name,
      description: sk.description || '',
      sourceType,
      originLabel: sk.origin?.label || null,
    });
  };

  // Stage 1：按包分桶，确定哪些整包锁定、哪些进入 Stage 2 语义分组
  const pkgBuckets = new Map();
  const aiCandidates = [];
  for (const sk of candidates) {
    const label = sk.origin?.label;
    if (!label) {
      aiCandidates.push(sk);
      continue;
    }
    let arr = pkgBuckets.get(label);
    if (!arr) {
      arr = [];
      pkgBuckets.set(label, arr);
    }
    arr.push(sk);
  }

  for (const [label, list] of pkgBuckets) {
    const matchedExisting = existingOriginMap.get(label.toLowerCase());
    if (matchedExisting) {
      for (const sk of list) {
        pushAssignment(matchedExisting, sk, 'package', '同包并入已有组');
      }
      continue;
    }
    const validLabel = typeof isValidGroupName === 'function' ? isValidGroupName(label) : Boolean(label);
    if (list.length >= PACKAGE_COHESION_MIN && list.length <= PACKAGE_COHESION_MAX && validLabel) {
      const target = existingCaseMap.get(label.toLowerCase()) || label;
      for (const sk of list) {
        pushAssignment(target, sk, 'package', '同包自动聚拢');
      }
      continue;
    }
    for (const sk of list) {
      aiCandidates.push(sk);
    }
  }

  // Stage 2：单技能包、无来源散装 skill 及超大合集包交给 Hydrogen 模型按用途分组
  let usedLlm = false;
  let modelUsed = null;
  let tokenUsage = { input: 0, output: 0 };

  if (aiCandidates.length > 0) {
    if (typeof llmClassifyFn !== 'function') {
      throw new Error('缺少模型分类执行器 llmClassifyFn');
    }

    // 将 Stage 1 已形成的同包组也作为上下文提供给模型，便于单技能或相关技能就近并入
    const contextMap = new Map();
    for (const g of existingGroups) {
      contextMap.set(g.id, { id: g.id, title: g.title || g.id, skills: [...(g.skills || [])] });
    }
    for (const [tg, bucket] of draftBuckets) {
      const base = contextMap.get(tg) || { id: tg, title: tg, skills: [] };
      base.skills = [...new Set([...base.skills, ...bucket.skills.map((s) => s.name)])];
      contextMap.set(tg, base);
    }
    const contextGroups = [...contextMap.values()];
    const contextCaseMap = new Map(contextGroups.map((g) => [g.id.toLowerCase(), g.id]));

    const llmRes = await llmClassifyFn({
      skills: aiCandidates,
      existingGroups: contextGroups,
    });
    usedLlm = true;
    modelUsed = llmRes?.modelUsed || null;
    tokenUsage = llmRes?.tokenUsage || { input: 0, output: 0 };

    const aiByName = new Map(aiCandidates.map((s) => [s.name, s]));
    const assignedAi = new Set();
    const rawGroups = Array.isArray(llmRes?.parsed?.groups) ? llmRes.parsed.groups : [];

    for (const entry of rawGroups) {
      if (!entry || typeof entry !== 'object') continue;
      const rawTitle = String(entry.title || entry.id || '').trim();
      const matched = contextCaseMap.get(rawTitle.toLowerCase()) || contextCaseMap.get(String(entry.id || '').toLowerCase());
      const targetGroup = matched || sanitizeGroupTitle(rawTitle, isValidGroupName);
      const memberList = Array.isArray(entry.skills) ? entry.skills : [];
      for (const rawName of memberList) {
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name || !aiByName.has(name) || assignedAi.has(name)) continue;
        assignedAi.add(name);
        pushAssignment(targetGroup, aiByName.get(name), 'ai', 'AI 按用途归类');
      }
    }

    // 兜底处理模型极少数遗漏的技能，保证一个不少
    for (const sk of aiCandidates) {
      if (!assignedAi.has(sk.name)) {
        pushAssignment('其他工具', sk, 'ai', 'AI 按用途归类');
      }
    }
  }

  const proposals = [...draftBuckets.values()]
    .map((bucket) => {
      const types = new Set(bucket.skills.map((s) => s.sourceType));
      const sourceType = types.size > 1 ? 'mixed' : (types.values().next().value || 'ai');
      return {
        targetGroup: bucket.targetGroup,
        isNewGroup: !existingIdSet.has(bucket.targetGroup),
        sourceType,
        reason: [...bucket.reasons].join(' + '),
        skills: bucket.skills.sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => {
      if (a.isNewGroup !== b.isNewGroup) return a.isNewGroup ? 1 : -1;
      return a.targetGroup.localeCompare(b.targetGroup, 'zh-CN');
    });

  const totalAssigned = proposals.reduce((sum, p) => sum + p.skills.length, 0);
  return {
    proposals,
    usedLlm,
    modelUsed,
    tokenUsage,
    totalAssigned,
  };
}
