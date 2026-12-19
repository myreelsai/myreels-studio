import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { resolveEpisodeId } from '../story/client.js';
import {
  bindAssetVoice,
  characterProfile,
  charactersInShots,
  fetchVoiceLibrary,
  parseShotSpeakers,
  resolveAssetVoice,
  unbindAssetVoice,
  voiceCandidatesForCharacter,
  voicePreviewPath,
  voiceTraitsOf,
} from '../story/voice.js';

const CANDIDATE_PROPS = {
  pageId: { type: 'number' },
  title: { type: 'string' },
  base: { type: 'string' },
  version: { type: 'number' },
  gender: { type: 'string' },
  ageBands: { type: 'array', items: { type: 'string' } },
  tags: { type: 'array', items: { type: 'string' } },
  url: { type: 'string' },
  reason: { type: 'string' },
};

export default function createTool(config) {
  return defineTool({
    name: 'myreels_voice',
    description:
      '角色音色（免费，plan 只读）：plan=列出角色当前绑定 + 候选音色（按性别/年龄给事实理由、同族优先新版本），并回报本集哪些发声角色还没绑定；bind/unbind=写入或清除角色音色绑定（bind 需 confirm=true）。音色由 Agent 按角色特点选，代码只给候选与事实；本集出场角色未绑定音色会被 run_advance / preflight 阻止生成分镜。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      action: { type: 'string', description: 'plan（默认，只读）/ bind / unbind' },
      bindings: {
        type: 'array',
        description: 'bind/unbind 用：每项 {assetId | assetName, voicePageId | voiceUrl, voiceName}',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            assetId: { type: 'string' },
            assetName: { type: 'string' },
            voicePageId: { type: 'number' },
            voiceUrl: { type: 'string' },
            voiceName: { type: 'string' },
          },
        },
      },
      limit: { type: 'number', description: '每个角色返回多少候选音色（默认 5）' },
      lang: { type: 'string', description: '音色库语言：zh（默认）/ ja / en' },
      confirm: { type: 'boolean', description: 'bind/unbind 必须显式传 true 才写入' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          action: { type: 'string' },
          librarySize: { type: 'number' },
          characters: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                assetId: { type: 'string' },
                name: { type: 'string' },
                gender: { type: 'string' },
                age: { type: 'string' },
                identity: { type: 'string' },
                role: { type: 'string' },
                occupation: { type: 'string' },
                personality: { type: 'string' },
                traits: { type: 'array', items: { type: 'string' } },
                boundVoice: { type: 'string' },
                boundMode: { type: 'string' },
                candidates: { type: 'array', items: { type: 'object', additionalProperties: false, properties: CANDIDATE_PROPS } },
              },
            },
          },
          bound: { type: 'number' },
          unbound: { type: 'number' },
          unboundNames: { type: 'array', items: { type: 'string' } },
          previewPath: { type: 'string' },
          shotsWithDialogue: { type: 'number' },
          shotsMissingVoice: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                shotNo: { type: 'number' },
                speakers: { type: 'array', items: { type: 'string' } },
                missing: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                ok: { type: 'boolean' },
                message: { type: 'string' },
                voiceName: { type: 'string' },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`voice ${value.runId}: ${value.action}（音色库 ${value.librarySize} 条，已绑定 ${value.bound}/${value.bound + value.unbound}）`];
        if (value.action === 'plan') {
          for (const character of value.characters || []) {
            const attrs = [character.gender, character.age, character.identity].filter(Boolean).join('·') || '属性缺失';
            const head = `- ${character.name}（${attrs}）`;
            const profileLine = [character.traits?.length ? `特质 ${character.traits.join('/')}` : '',
              character.role ? `剧情身份 ${String(character.role).slice(0, 40)}` : '',
              character.personality ? `性格 ${String(character.personality).slice(0, 30)}` : '',
              character.occupation ? `职业 ${String(character.occupation).slice(0, 20)}` : ''].filter(Boolean).join('；');
            if (character.boundVoice) {
              lines.push(`${head} 已绑定: ${character.boundVoice}${character.boundMode === 'audio_url' ? '（参考音频）' : character.boundMode === 'voice_id' ? '（音色ID）' : '（文字描述）'}`);
              if (profileLine) lines.push(`    ${profileLine}`);
              continue;
            }
            lines.push(`${head} 未绑定`);
            if (profileLine) lines.push(`    ${profileLine}`);
            for (const candidate of character.candidates || []) {
              lines.push(`    · ${candidate.title}（v${candidate.version || 0}）${candidate.reason ? ` — ${candidate.reason}` : ''}`);
            }
          }
          if (value.unboundNames?.length) lines.push(`  ! 未绑定: ${value.unboundNames.join('、')}`);
          for (const shot of value.shotsMissingVoice || []) {
            lines.push(`  ! 分镜 ${shot.shotNo}: 出场 ${shot.speakers.join('、')}；缺音色 ${shot.missing.join('、')}`);
          }
          if (value.unbound > 0 && value.previewPath) {
            lines.push(`  → 也可以让用户到资产预览直接绑定（可试听候选、也可上传自定义音色）: ${value.previewPath}`);
          }
          lines.push('  → 由你按角色性别/年龄/身份/性格选音色（同族优先新版本），再 myreels_voice(action="bind", confirm=true) 写入；run_advance 生成分镜时会注入参考音频');
        } else {
          for (const result of value.results || []) {
            lines.push(`- ${result.name}: ${result.ok ? 'OK' : '失败'}${result.voiceName ? ` ${result.voiceName}` : ''}${result.message ? ` — ${result.message}` : ''}`);
          }
        }
        for (const blocker of value.blockers || []) lines.push(`  · ${blocker}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const action = String(args?.action || 'plan').toLowerCase();
      const limit = Math.max(1, Math.min(12, Number(args?.limit) || 5));
      const blockers = [];
      const results = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = state ? await loginToken(base, credentialsOf(cfg)) : '';
      if (state && !token) blockers.push('登录态无效，请先完成 MyReels SSO 登录');
      if (!['plan', 'bind', 'unbind'].includes(action)) blockers.push(`不支持的 action：${action}（plan / bind / unbind）`);
      if (action !== 'plan' && args?.confirm !== true) blockers.push(`${action} 需要 confirm=true 才写入音色绑定`);

      let assets = [];
      let shots = [];
      if (state && token && !blockers.length) {
        const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
        assets = assetsRes.json?.data?.items || [];
        const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
        shots = shotsRes.json?.data?.items || [];
      }
      const characterAssets = assets.filter((asset) => String(asset?.assetType || '') === 'character');
      const isCharacter = (asset) => String(asset?.assetType || '') === 'character';
      let charactersSource = characterAssets;

      if (action !== 'plan' && !blockers.length) {
        const bindings = Array.isArray(args?.bindings) ? args.bindings : [];
        if (!bindings.length) blockers.push('bindings 不能为空');
        const lang = String(args?.lang || '').trim();
        const library = action === 'bind'
          ? await fetchVoiceLibrary(base, token, { lang })
          : { voices: [] };
        if (action === 'bind' && !library.voices.length) blockers.push(`音色库读取失败：${library.error || '空列表'}`);
        for (const binding of bindings) {
          const assetId = String(binding?.assetId || '');
          const assetName = String(binding?.assetName || '').trim();
          const asset = characterAssets.find((item) => String(item.id) === assetId)
            || (assetName ? characterAssets.find((item) => String(item.name) === assetName || String(item.displayName || '') === assetName) : null);
          if (!asset) {
            results.push({ name: assetName || assetId || '(未指定)', ok: false, message: '项目里找不到这个角色资产' });
            continue;
          }
          const label = String(asset.displayName || asset.name || asset.id);
          if (action === 'unbind') {
            const res = await unbindAssetVoice(base, token, asset.id);
            results.push({ name: label, ok: res.ok, message: res.ok ? '已解绑' : `HTTP ${res.status} ${res.text}` });
            continue;
          }
          const pageId = Number(binding?.voicePageId || 0);
          const voiceUrl = String(binding?.voiceUrl || '').trim();
          const picked = pageId ? library.voices.find((voice) => voice.pageId === pageId) : null;
          const voice = voiceUrl || picked?.url || '';
          const voiceName = String(binding?.voiceName || '').trim() || picked?.title || '';
          if (!voice) {
            results.push({
              name: label,
              ok: false,
              message: pageId && !picked ? `音色库里没有 pageId=${pageId} 的音色` : (pageId ? `音色 ${pageId} 没有可用的音频地址` : '缺少 voicePageId 或 voiceUrl'),
            });
            continue;
          }
          const res = await bindAssetVoice(base, token, asset.id, { voice, voiceName });
          results.push({ name: label, ok: res.ok, voiceName, message: res.ok ? '已绑定' : `HTTP ${res.status} ${res.text}` });
        }
      }

      // 写入后重新拉一次资产，避免返回的绑定状态/候选/缺音色名单还是写入前的快照。
      if (action !== 'plan' && results.some((result) => result.ok)) {
        const refreshed = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
        const items = refreshed.json?.data?.items;
        if (Array.isArray(items)) charactersSource = items.filter(isCharacter);
      }

      const library = action === 'plan' && token
        ? await fetchVoiceLibrary(base, token, { lang: args?.lang })
        : { voices: [] };
      if (action === 'plan' && token && !library.voices.length) blockers.push(`音色库读取失败：${library.error || '空列表'}`);

      const profiles = charactersSource.map((asset) => ({ profile: characterProfile(asset), asset }));
      const characters = profiles.map(({ profile, asset }) => {
        const bound = resolveAssetVoice(asset);
        return {
          assetId: profile.assetId,
          name: profile.name || profile.assetName,
          gender: profile.gender,
          age: profile.age,
          identity: profile.identity,
          role: profile.role,
          occupation: profile.occupation,
          personality: profile.personality,
          traits: voiceTraitsOf(profile).labels,
          boundVoice: bound ? (bound.voiceName || bound.voice) : '',
          boundMode: bound ? bound.mode : '',
          candidates: bound ? [] : voiceCandidatesForCharacter(library.voices, profile, { limit }),
        };
      });
      const unboundNames = characters.filter((character) => !character.boundVoice).map((character) => character.name).filter(Boolean);

      const shotFacts = [];
      let shotsWithDialogue = 0;
      if (profiles.length && shots.length) {
        const searchable = profiles.map(({ profile, asset }) => ({ ...profile, asset }));
        for (const shot of shots) {
          const prompt = shot?.prompt || shot?.description || '';
          if (parseShotSpeakers(prompt, searchable).length) shotsWithDialogue += 1;
          // 与 run_advance 的门禁同口径：参考图标签里的角色也算出场，不然 plan 说通过、生成却被拦。
          const present = charactersInShots([shot], profiles.map(({ asset }) => asset));
          if (!present.length) continue;
          const missing = present
            .filter((character) => !resolveAssetVoice(character.asset))
            .map((character) => character.name);
          if (missing.length) {
            shotFacts.push({
              shotNo: Number(shot.shotNo) || 0,
              speakers: present.map((character) => character.name),
              missing,
            });
          }
        }
      }

      const bound = characters.filter((character) => character.boundVoice).length;
      return {
        ok: blockers.length === 0,
        runId,
        action,
        librarySize: library.voices.length,
        characters: characters.slice(0, 30),
        bound,
        unbound: characters.length - bound,
        unboundNames,
        previewPath: voicePreviewPath(runId),
        shotsWithDialogue,
        shotsMissingVoice: shotFacts.slice(0, 50),
        results,
        blockers,
      };
    },
  });
}