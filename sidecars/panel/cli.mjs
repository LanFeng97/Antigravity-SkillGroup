#!/usr/bin/env node
/**
 * 「技能组 (Skill Groups)」命令行管理入口。
 * 支持：init-and-sync | status | enable <组名...> | disable <组名...> | sync | import-dsh | smart-group [--preview]
 */
import { createSkillGroupsEngine } from './groups-core.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || 'status';

function takeFlag(name) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return '';
}

const cwdArg = takeFlag('--cwd');
const convArg = takeFlag('--conv');
const modelArg = takeFlag('--model');
const scopeMode = args.includes('--global') ? 'global' : (cwdArg ? 'workspace' : 'auto');
const positionals = [];
for (let i = 1; i < args.length; i += 1) {
  if (args[i] === '--cwd' || args[i] === '--conv' || args[i] === '--model') {
    i += 1;
    continue;
  }
  if (args[i].startsWith('--')) continue;
  positionals.push(args[i]);
}

const engine = createSkillGroupsEngine();
const reqCtx = { cwd: cwdArg || undefined, conversationId: convArg || undefined, scopeMode };

function printState(st) {
  const scopeLabel = st.scope === 'workspace'
    ? `工作区 (${st.projectRoot})`
    : '全局兜底 (~/.gemini/config/skills)';
  console.log(`技能组状态 [${scopeLabel}]`);
  console.log(`   - 分组文件: ${st.groupFile}`);
  console.log(`   - 占位目录: ${st.stubDir}`);
  console.log(`   - 占位同步: ${st.synced ? '已同步' : '待同步'} (${st.stubCount}/${st.expectStubs})`);
  console.log(`   - 节省估算: 约 ${st.savedTokens} tokens/轮 | 未归组(Default): ${st.ungroupedCount} 个`);
  for (const g of st.groups) {
    const mark = g.enabled ? '[ON ]' : '[OFF]';
    const def = g.isDefault ? ' (默认)' : '';
    console.log(`   ${mark} ${g.title}: ${g.available}/${g.members} (~${g.tokens} tok)${def}`);
  }
}

async function main() {
  if (cmd === 'init-and-sync') {
    const initialized = await engine.ensureInitialized();
    const res = await engine.syncCurrentScope(reqCtx);
    console.log(initialized ? '已完成首次初始化（已导入 DSH 分组）并同步占位。' : '已完成占位同步。');
    printState(res.state);
    return;
  }
  if (cmd === 'import-dsh') {
    const out = await engine.runAutoGroup({ ...reqCtx, mode: 'import-dsh' });
    console.log('已从 DSH 同步分组配置。');
    printState(out);
    return;
  }
  if (cmd === 'sync') {
    const res = await engine.syncCurrentScope(reqCtx);
    printState(res.state);
    return;
  }
  if (cmd === 'enable' || cmd === 'disable') {
    if (positionals.length === 0) {
      throw new Error(`请指定至少一个组名，例如: node cli.mjs ${cmd} Godot`);
    }
    const cur = await engine.getState(reqCtx);
    const curEnabled = new Set(cur.groups.filter((g) => g.enabled).map((g) => g.id));
    for (const target of positionals) {
      if (!cur.groups.some((g) => g.id === target)) {
        throw new Error(`未知组名: ${target}`);
      }
      if (cmd === 'enable') curEnabled.add(target);
      else curEnabled.delete(target);
    }
    const res = await engine.setEnabledGroups({
      ...reqCtx,
      enabled: [...curEnabled],
      persistAsWorkspaceDefault: args.includes('--default'),
    });
    printState(res.state);
    return;
  }
  if (cmd === 'smart-group') {
    const plan = await engine.planSmartAutoGroup({
      ...reqCtx,
      ...(modelArg ? { model: modelArg } : {}),
    });
    if (!plan.proposals || plan.proposals.length === 0) {
      console.log('当前 Default 中没有可归组的技能（skill-groups 默认保留在未归组）。');
      return;
    }
    const llmDesc = plan.usedLlm
      ? `模型: ${plan.modelUsed || 'hydrogen'} (in=${plan.tokenUsage?.input || 0}, out=${plan.tokenUsage?.output || 0})`
      : '同包离线直连（0 模型额度消耗）';
    console.log(`智能分组预览 | 拟处理 ${plan.totalAssigned} 个技能 | ${llmDesc}`);
    for (const p of plan.proposals) {
      const kind = p.isNewGroup ? '[新组]' : '[并入]';
      const names = p.skills.map((s) => `${s.name}(${s.sourceType === 'package' ? '同包' : 'AI'})`).join(', ');
      console.log(`   ${kind} ${p.targetGroup} (${p.reason}): ${names}`);
    }
    if (plan.protectedSkipped?.length) {
      console.log(`   [跳过自身保护] ${plan.protectedSkipped.join(', ')}`);
    }
    if (args.includes('--preview')) {
      console.log('（仅预览模式，未修改任何配置；去掉 --preview 可直接应用）');
      return;
    }
    const applied = await engine.applySmartAutoGroup({
      ...reqCtx,
      proposals: plan.proposals,
    });
    console.log(`已应用智能分组：新增归类 ${applied.applied.assignedCount} 个技能，新建 ${applied.applied.createdGroups.length} 个组。`);
    printState(applied);
    return;
  }
  if (cmd === 'status') {
    const st = await engine.getState(reqCtx);
    printState(st);
    return;
  }
  throw new Error(`未知命令: ${cmd}`);
}

main().catch((err) => {
  console.error('执行失败:', err?.message || err);
  process.exitCode = 1;
});
