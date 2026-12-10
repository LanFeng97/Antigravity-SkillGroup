import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STUB_MARKER, createSkillGroupsEngine } from './groups-core.mjs';
import { bootSkillGroupsRuntime } from './main.mjs';

function makeSkill(dir, name, desc = 'Test skill description', extraMeta = '') {
  const target = join(dir, name);
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${desc}\n${extraMeta}---\n\n# ${name}\n`,
    'utf8'
  );
}

async function runTests() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sg-test-'));
  try {
    const homeDir = join(tempRoot, 'home');
    const geminiConfigDir = join(homeDir, '.gemini', 'config');
    const geminiSkillsDir = join(geminiConfigDir, 'skills');
    const agentsSkillsDir = join(homeDir, '.agents', 'skills');
    const dshHome = join(tempRoot, 'dsh');
    const dataDir = join(geminiConfigDir, 'skill-groups');
    const wsDir = join(tempRoot, 'workspace-a');
    mkdirSync(join(wsDir, '.git'), { recursive: true });
    mkdirSync(geminiSkillsDir, { recursive: true });
    mkdirSync(agentsSkillsDir, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // 准备模拟技能与 DSH 分组文件
    makeSkill(geminiSkillsDir, 'godot-master', 'Godot lead architect');
    makeSkill(geminiSkillsDir, 'ego-browser', 'Browser automation');
    makeSkill(agentsSkillsDir, 'godot-2d-movement', 'Godot 2D movement');
    makeSkill(agentsSkillsDir, 'ue-cpp-foundations', 'UE C++ foundations');
    makeSkill(agentsSkillsDir, 'xuanxue-bazi', 'Bazi reading');
    makeSkill(agentsSkillsDir, 'pdf', 'PDF processing');
    makeSkill(agentsSkillsDir, 'foo-alpha', 'Foo alpha');
    makeSkill(agentsSkillsDir, 'foo-beta', 'Foo beta');
    makeSkill(agentsSkillsDir, 'custom-src', 'From custom url', 'metadata:\n  author: https://github.com/acme/tools\n');

    // 在工作区 .agents/skills 放一个真实技能，验证零改动；在 _agents/skills 放一个用户自建同名冲突技能
    makeSkill(join(wsDir, '.agents', 'skills'), 'ws-dsh-skill', 'DSH workspace skill');
    makeSkill(join(wsDir, '_agents', 'skills'), 'ue-cpp-foundations', 'User custom UE skill without watermark');

    writeFileSync(
      join(dshHome, 'skill-groups.json'),
      JSON.stringify({
        version: 1,
        groups: {
          Godot: { prefixes: ['godot-'], skills: ['godot-2d-movement'] },
          'Unreal Engine': { prefixes: ['ue-', 'unreal-'], skills: ['ue-cpp-foundations'] },
          '玄学': { prefixes: [], skills: ['xuanxue-bazi'] },
          '默认启用': { prefixes: [], skills: ['ego-browser', 'pdf'] },
        },
        defaults: { enabled: ['默认启用'] },
      }),
      'utf8'
    );

    let aiCapturedNames = [];
    const engine = createSkillGroupsEngine({
      homeDir,
      geminiConfigDir,
      geminiSkillsDir,
      agentsSkillsDir,
      builtinSkillsDir: join(tempRoot, 'builtin-empty'),
      builtinPluginsDir: join(tempRoot, 'builtin-plugins-empty'),
      dshHome,
      dataDir,
      llmClassifyFn: async ({ skills: aiSkills }) => {
        aiCapturedNames = aiSkills.map((s) => s.name).sort();
        return {
          modelUsed: 'gemini-4-hydrogen-mock',
          tokenUsage: { input: 120, output: 42 },
          parsed: {
            groups: [
              {
                title: '自动化杂项',
                skills: aiCapturedNames,
              },
            ],
          },
        };
      },
      detectHostContextFn: async (ex) => ({
        conversationId: ex.conversationId || 'conv-test-1',
        conversationTitle: 'Test',
        projectId: ex.cwd ? 'proj-1' : 'outside-of-project',
        cwd: ex.cwd || null,
        projectRoot: ex.cwd || null,
      }),
    });

    // 1. 首次初始化导入 DSH 并自动用 prefixes 收编 godot-master
    const inited = await engine.ensureInitialized();
    assert.equal(inited, true);
    const stGlobal = await engine.getState({ scopeMode: 'global' });
    const godotGroup = stGlobal.groups.find((g) => g.id === 'Godot');
    assert.ok(godotGroup.skills.includes('godot-master'), 'godot-master 应被 prefix 收编进 Godot');
    assert.equal(godotGroup.enabled, false, 'Godot 默认关闭');
    assert.equal(stGlobal.groups.find((g) => g.id === '默认启用').enabled, true, '默认启用应为开启');

    // 2. 全局同步：xuanxue-bazi 写占位；godot-master 被暂存到 stash/ 并写占位；ego-browser 保持在原位
    const syncGlobalRes = await engine.syncCurrentScope({ scopeMode: 'global' });
    assert.ok(existsSync(join(geminiSkillsDir, '_hidden-xuanxue-bazi', 'SKILL.md')));
    assert.ok(readFileSync(join(geminiSkillsDir, '_hidden-xuanxue-bazi', 'SKILL.md'), 'utf8').includes(STUB_MARKER));
    assert.ok(!existsSync(join(geminiSkillsDir, 'godot-master')), 'godot-master 应已移入 stash');
    assert.ok(existsSync(join(dataDir, 'stash', 'godot-master', 'SKILL.md')));
    assert.ok(existsSync(join(geminiSkillsDir, '_hidden-godot-master', 'SKILL.md')));
    assert.ok(existsSync(join(geminiSkillsDir, 'ego-browser', 'SKILL.md')), 'ego-browser 应保持启用未移动');
    assert.equal(syncGlobalRes.state.synced, true);

    // 3. 全局启用 Godot，确认 godot-master 自动从 stash 移回且占位清理
    await engine.setEnabledGroups({ scopeMode: 'global', enabled: ['默认启用', 'Godot'] });
    assert.ok(existsSync(join(geminiSkillsDir, 'godot-master', 'SKILL.md')), 'godot-master 应已从 stash 还原');
    assert.ok(!existsSync(join(geminiSkillsDir, '_hidden-godot-master')));

    // 4. 工作区同步：占位只写进 _agents/skills/，不碰 .agents/skills/，且不覆盖用户无水印同名技能
    const wsSync = await engine.setEnabledGroups({ scopeMode: 'workspace', cwd: wsDir, enabled: ['默认启用'] });
    assert.ok(existsSync(join(wsDir, '_agents', 'skills', '_hidden-xuanxue-bazi', 'SKILL.md')));
    assert.ok(wsSync.actions.conflicts.includes('ue-cpp-foundations'), '应跳过无水印用户目录并报冲突');
    assert.equal(
      readFileSync(join(wsDir, '_agents', 'skills', 'ue-cpp-foundations', 'SKILL.md'), 'utf8').includes(STUB_MARKER),
      false
    );
    assert.ok(existsSync(join(wsDir, '.agents', 'skills', 'ws-dsh-skill', 'SKILL.md')));
    assert.ok(!existsSync(join(wsDir, '.agents', 'skills', '_hidden-xuanxue-bazi')));

    // 5. 自动分组（前缀族 + 按来源）
    const pfRes = await engine.runAutoGroup({ mode: 'prefix-family', scopeMode: 'global' });
    assert.ok(pfRes.groups.some((g) => g.id === 'Foo' && g.skills.includes('foo-alpha') && g.skills.includes('foo-beta')));
    const srcRes = await engine.runAutoGroup({ mode: 'source', scopeMode: 'global' });
    assert.ok(srcRes.groups.some((g) => g.id === 'acme/tools' && g.skills.includes('custom-src')));

    // 6. HTTP Sidecar 服务往返与鉴权测试
    const runtime = await bootSkillGroupsRuntime({
      engine,
      forceStandalone: true,
      standalonePort: 0,
    });
    try {
      const base = `http://127.0.0.1:${runtime.port}`;
      const unauth = await fetch(`${base}/api/state`);
      assert.equal(unauth.status, 401);

      const pageHtml = await (await fetch(`${base}/`)).text();
      assert.ok(pageHtml.includes('data-view-mode="aux"'));
      const manageHtml = await (await fetch(`${base}/manage`)).text();
      assert.ok(manageHtml.includes('data-view-mode="full"'));
      assert.ok(manageHtml.includes('sg-smart-group-btn'));
      assert.ok(manageHtml.includes('sg-smart-preview'));

      const cssText = await (await fetch(`${base}/ui.css`)).text();
      const definedVars = [...cssText.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]);
      assert.ok(definedVars.length > 0);
      assert.ok(definedVars.every((name) => name.startsWith('--sg-')));
      assert.ok(cssText.includes(':root[data-theme="dark"]'));
      assert.ok(cssText.includes(':root[data-theme="light"]'));
      assert.match(cssText, /\.sg-default-pane\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/);

      const jsText = await (await fetch(`${base}/ui.js`)).text();
      assert.ok(jsText.includes('syncTheme'));
      assert.ok(jsText.includes('dataset.theme'));
      assert.ok(jsText.includes('MutationObserver'));
      assert.ok(jsText.includes('/api/smart-group-preview'));
      assert.ok(jsText.includes('/api/smart-group-apply'));
      assert.ok(jsText.includes('res.text()'));

      const sidecarCfg = JSON.parse(readFileSync(new URL('./sidecar.json', import.meta.url), 'utf8'));
      const auxView = (sidecarCfg.ui_config?.views || []).find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
      assert.equal(auxView?.show_in_toolbar, true);

      const stateResp = await (
        await fetch(`${base}/api/state?scopeMode=global`, {
          headers: { 'x-sidecar-token': runtime.standaloneToken },
        })
      ).json();
      assert.equal(stateResp.ok, true);
      assert.ok(Array.isArray(stateResp.groups) && stateResp.groups.length >= 5);

      const setResp = await (
        await fetch(`${base}/api/set`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-sidecar-token': runtime.standaloneToken,
          },
          body: JSON.stringify({ scopeMode: 'global', enabled: ['默认启用'] }),
        })
      ).json();
      assert.equal(setResp.state.synced, true);
      assert.ok(existsSync(join(geminiSkillsDir, '_hidden-godot-master', 'SKILL.md')));

      // 7. 智能自动分组（同包优先 + 模型语义预览与确认落盘）
      makeSkill(agentsSkillsDir, 'kit-one', 'Kit skill 1');
      makeSkill(agentsSkillsDir, 'kit-two', 'Kit skill 2');
      makeSkill(agentsSkillsDir, 'kit-three', 'Kit skill 3');
      makeSkill(agentsSkillsDir, 'custom-src-extra', 'Extra skill from acme/tools');
      makeSkill(agentsSkillsDir, 'solo-helper', 'Single skill package helper');
      makeSkill(agentsSkillsDir, 'loose-alpha', 'Loose skill alpha');
      makeSkill(agentsSkillsDir, 'loose-beta', 'Loose skill beta');
      writeFileSync(
        join(homeDir, '.agents', '.skill-lock.json'),
        JSON.stringify({
          skills: {
            'kit-one': { source: 'pkg-a/kit' },
            'kit-two': { source: 'pkg-a/kit' },
            'kit-three': { source: 'pkg-a/kit' },
            'custom-src-extra': { source: 'acme/tools' },
            'solo-helper': { source: 'solo/tool' },
          },
        }),
        'utf8'
      );

      const demoPluginDir = join(geminiConfigDir, 'plugins', 'demo-plugin');
      mkdirSync(join(demoPluginDir, 'skills'), { recursive: true });
      writeFileSync(join(demoPluginDir, 'plugin.json'), JSON.stringify({ name: 'demo-plugin' }), 'utf8');
      makeSkill(join(demoPluginDir, 'skills'), 'demo-one', 'Demo plugin skill 1');
      makeSkill(join(demoPluginDir, 'skills'), 'demo-two', 'Demo plugin skill 2');

      const sgSelfPluginDir = join(geminiConfigDir, 'plugins', 'skill-groups');
      mkdirSync(join(sgSelfPluginDir, 'skills'), { recursive: true });
      writeFileSync(join(sgSelfPluginDir, 'plugin.json'), JSON.stringify({ name: 'skill-groups' }), 'utf8');
      makeSkill(join(sgSelfPluginDir, 'skills'), 'skill-groups', 'Skill groups control skill');

      const groupFilePath = join(dataDir, 'skill-groups.json');
      const beforeGroupFile = readFileSync(groupFilePath, 'utf8');

      const previewResp = await (
        await fetch(`${base}/api/smart-group-preview`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-sidecar-token': runtime.standaloneToken,
          },
          body: JSON.stringify({ scopeMode: 'global' }),
        })
      ).json();

      assert.equal(previewResp.ok, true);
      assert.equal(previewResp.usedLlm, true);
      assert.deepEqual(aiCapturedNames, ['loose-alpha', 'loose-beta', 'solo-helper'], '同包技能与受保护技能不应发给 AI');
      assert.ok(previewResp.protectedSkipped.includes('skill-groups'));
      assert.ok(previewResp.proposals.some((p) => p.targetGroup === 'pkg-a/kit' && p.sourceType === 'package' && p.skills.length === 3));
      assert.ok(previewResp.proposals.some((p) => p.targetGroup === 'demo-plugin' && p.sourceType === 'package' && p.skills.length === 2));
      assert.ok(previewResp.proposals.some((p) => p.targetGroup === 'acme/tools' && p.isNewGroup === false && p.skills.some((s) => s.name === 'custom-src-extra')));
      assert.ok(previewResp.proposals.some((p) => p.targetGroup === '自动化杂项' && p.sourceType === 'ai' && p.skills.length === 3));
      assert.equal(readFileSync(groupFilePath, 'utf8'), beforeGroupFile, '预览阶段不得提前改写 skill-groups.json');

      // 模拟用户在预览中改名「自动化杂项」→「日常工具」，并取消勾选 loose-beta
      const editedProposals = previewResp.proposals.map((p) => {
        if (p.targetGroup === '自动化杂项') {
          return {
            targetGroup: '日常工具',
            skills: p.skills.filter((s) => s.name !== 'loose-beta').map((s) => s.name),
          };
        }
        return { targetGroup: p.targetGroup, skills: p.skills.map((s) => s.name) };
      });

      const applyResp = await (
        await fetch(`${base}/api/smart-group-apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-sidecar-token': runtime.standaloneToken,
          },
          body: JSON.stringify({ scopeMode: 'global', proposals: editedProposals }),
        })
      ).json();

      assert.equal(applyResp.ok, true);
      assert.ok(applyResp.applied.createdGroups.includes('pkg-a/kit'));
      assert.ok(applyResp.applied.createdGroups.includes('demo-plugin'));
      assert.ok(applyResp.applied.createdGroups.includes('日常工具'));
      assert.equal(applyResp.groups.find((g) => g.id === '日常工具')?.enabled, true, '新建组应在当前作用域默认开启');
      assert.deepEqual(applyResp.defaults, ['默认启用'], '全局默认启用名单不应被冲掉');
      assert.ok(applyResp.ungrouped.includes('loose-beta'), '取消勾选的技能应留在 Default');
      assert.ok(applyResp.ungrouped.includes('skill-groups'), 'skill-groups 应保留在 Default');

      // 8. 洁净环境（无 DSH_HOME）首次初始化与未配置 DSH 同步报错提示验证
      const cleanEngine = createSkillGroupsEngine({
        homeDir: join(tempRoot, 'clean-home'),
        geminiConfigDir: join(tempRoot, 'clean-home', '.gemini', 'config'),
        geminiSkillsDir: join(tempRoot, 'clean-home', '.gemini', 'config', 'skills'),
        agentsSkillsDir: join(tempRoot, 'clean-home', '.agents', 'skills'),
        builtinSkillsDir: join(tempRoot, 'builtin-empty'),
        builtinPluginsDir: join(tempRoot, 'builtin-plugins-empty'),
        dshHome: join(tempRoot, 'missing-dsh'),
        dataDir: join(tempRoot, 'clean-home', '.gemini', 'config', 'skill-groups'),
      });
      assert.equal(await cleanEngine.ensureInitialized(), true);
      const cleanState = await cleanEngine.getState({ scopeMode: 'global' });
      assert.deepEqual(cleanState.groups, [], '无 DSH 且无预设前缀技能时应保持空分组而非生成空壳组');
      await assert.rejects(() => cleanEngine.importFromDsh(), /未找到 DSH 分组配置/);
    } finally {
      await runtime.shutdown();
    }

    console.log('ALL_SELFTESTS_PASSED');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
