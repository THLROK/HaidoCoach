import React from 'react';
import { createRoot } from 'react-dom/client';
import { ChatTransmuteMonitor } from './chat-monitor-ui.js';
import {
  getTransmuteDefinition,
  buildPendingTransmute,
  searchTransmuteCandidates,
  resolveTransmutePick,
} from './transmute-engine.js';
const h = React.createElement;
    const API_PATH = '/api/aram-mayhem';
    const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.5.0';
    const STORAGE_PREFIX = 'aram-mayhem-coach:picked:';
    const RARITY_LABELS = { prismatic: '棱彩', gold: '黄金', silver: '白银' };
    const MAX_OFFERED_AUGMENTS = 4;
    const MAX_PICKED_AUGMENTS = 6;

    function api(op, params = {}) {
      const url = new URL(API_PATH, window.location.origin);
      url.searchParams.set('op', op);
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === '') continue;
        url.searchParams.set(key, String(value));
      }
      return fetch(url, { headers: { accept: 'application/json' } }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.ok === false) {
          throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
        }
        return payload;
      });
    }

    function postApi(op, body = {}) {
      const url = new URL(API_PATH, window.location.origin);
      url.searchParams.set('op', op);
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.ok === false) {
          throw new Error(payload.error || `请求失败（HTTP ${response.status}）`);
        }
        return payload;
      });
    }

    function num(value) {
      const n = Number(value);
      return Number.isFinite(n) ? n : 0;
    }

    function rate(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      return `${value.toFixed(1)}%`;
    }

    function compactNumber(value) {
      const n = num(value);
      if (n >= 1000000) return `${(n / 1000000).toFixed(1)}m`;
      if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
      return String(n);
    }

    function asset(base, pathPart) {
      if (!pathPart) return '';
      if (/^https?:\/\//i.test(pathPart)) return pathPart;
      return `${base.replace(/\/$/, '')}/${String(pathPart).replace(/^\//, '')}`;
    }

    function TierBadge({ tier }) {
      const value = tier || '?';
      return h('span', { className: `amc-tier amc-tier-${String(value).toLowerCase()}`, title: `梯队 ${value}` }, value);
    }

    function Avatar({ src, alt, small, className = '' }) {
      const cls = `amc-avatar${small ? ' amc-avatar-sm' : ''}${className ? ` ${className}` : ''}`;
      if (!src) {
        return h('span', { className: `${cls} amc-avatar-fallback`, 'aria-hidden': true },
          String(alt || '?').slice(0, 1));
      }
      return h('img', {
        className: cls,
        src,
        alt: '',
        loading: 'lazy',
        onError: (event) => { event.currentTarget.style.visibility = 'hidden'; },
      });
    }

    function ItemChip({ item }) {
      if (!item) return null;
      return h('span', { className: 'amc-item-chip', title: `${item.name}${item.winRate ? ` · 胜率 ${rate(item.winRate)}` : ''}` },
        h(Avatar, { src: item.icon, alt: item.name, small: true }),
        h('span', { className: 'amc-item-name' }, item.name));
    }

    function Stat({ label, value, hint, tone = 'indigo', icon = null }) {
      return h('div', { className: `amc-stat amc-stat-${tone}` },
        h('div', { className: 'amc-stat-top' },
          h('span', { className: 'amc-stat-label' }, label),
          icon ? h('span', { className: `amc-stat-badge is-${tone}`, 'aria-hidden': true }, icon) : null),
        h('strong', { className: 'amc-stat-value' }, value),
        hint ? h('span', { className: 'amc-stat-hint' }, hint) : null);
    }

    function SvgIcon({ pathD, size = 15, strokeWidth = 1.8 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, Array.isArray(pathD) ? pathD.map((d, i) => h('path', { key: i, d })) : h('path', { d: pathD }));
    }

    function HeroQuickLoadout({ guide, loading }) {
      if (!guide) {
        return h('div', { className: 'amc-hero-loadout-box amc-hero-loadout-empty', 'data-testid': 'hero-quick-loadout' },
          h('span', { className: 'amc-muted amc-small' }, loading ? '正在读取英雄常规召唤师技能、加点与六神装…' : '选择英雄后在此速览常用召唤师技能、加点与常规六神装。'));
      }
      const primarySpells = guide.summoners?.[0] || null;
      const altSpells = guide.summoners?.slice(1).find((row) => (row.pickRate || 0) >= 2.5) || null;
      const primarySkill = guide.skills?.[0] || null;
      const altSkill = guide.skills?.slice(1).find((row) => (row.pickRate || 0) >= 12) || null;
      const stdBuild = guide.standardBuild || null;
      const sixItems = (stdBuild?.fullBuildOrder || []).slice(0, 6);

      return h('div', { className: 'amc-hero-loadout-box', 'data-testid': 'hero-quick-loadout' },
        h('div', { className: 'amc-loadout-top-row' },
          h('div', { className: 'amc-loadout-cell' },
            h('span', { className: 'amc-loadout-label' }, '常用召唤师技能'),
            primarySpells ? h('div', { className: 'amc-spell-row' },
              h('div', { className: 'amc-spell-icons' },
                (primarySpells.spellNames || []).map((name, i) => h('span', { key: i, className: 'amc-spell-pill', title: name },
                  primarySpells.spellIcons?.[i]
                    ? h('img', { src: primarySpells.spellIcons[i], alt: name, className: 'amc-spell-img', onError: (e) => { e.currentTarget.style.display = 'none'; } })
                    : null,
                  h('span', null, name)))),
              h('span', { className: 'amc-loadout-meta' }, `选取 ${rate(primarySpells.pickRate)} · 胜率 ${rate(primarySpells.winRate)}`),
              altSpells ? h('span', { className: 'amc-loadout-alt' }, `备选：${(altSpells.spellNames || []).join(' + ')}（${rate(altSpells.pickRate)}）`) : null)
              : h('span', { className: 'amc-muted amc-small' }, '暂无数据')),
          h('div', { className: 'amc-loadout-cell' },
            h('span', { className: 'amc-loadout-label' }, '技能加点顺序'),
            primarySkill ? h('div', { className: 'amc-skill-block' },
              h('div', { className: 'amc-skill-keys' },
                primarySkill.primary ? h('span', { className: 'amc-keycap is-primary' }, `主 ${primarySkill.primary}`) : null,
                primarySkill.secondary ? h('span', { className: 'amc-keycap is-secondary' }, `副 ${primarySkill.secondary}`) : null,
                primarySkill.tertiary ? h('span', { className: 'amc-keycap is-tertiary' }, `次 ${primarySkill.tertiary}`) : null,
                h('span', { className: 'amc-skill-r' }, '有 R 点 R')),
              h('span', { className: 'amc-loadout-meta' }, `${primarySkill.order} · 选取 ${rate(primarySkill.pickRate)} · 胜率 ${rate(primarySkill.winRate)}`),
              altSkill ? h('span', { className: 'amc-loadout-alt' }, `备选：${altSkill.label || altSkill.order}（${rate(altSkill.pickRate)}）`) : null)
              : h('span', { className: 'amc-muted amc-small' }, '暂无数据'))),
        h('div', { className: 'amc-loadout-build-row' },
          h('div', { className: 'amc-loadout-build-head' },
            h('span', { className: 'amc-loadout-label' }, `常规六神装示例${stdBuild?.archetype ? ` · ${stdBuild.archetype}` : ''}`),
            typeof stdBuild?.winRate === 'number' ? h('span', { className: 'amc-loadout-meta' }, `基准胜率 ${rate(stdBuild.winRate)} · 样本 ${compactNumber(stdBuild.sampleCount)}`) : null),
          sixItems.length ? h('div', { className: 'amc-six-grid' },
            sixItems.map((item, idx) => h('div', { key: `${item.id}-${idx}`, className: 'amc-six-slot', title: `${item.name}${item.winRate ? ` · 胜率 ${rate(item.winRate)}` : ''}` },
              h(Avatar, { src: item.icon, alt: item.name, small: true }),
              h('span', { className: 'amc-six-name' }, item.name))))
            : h('span', { className: 'amc-muted amc-small' }, '当前分段暂无稳定六神装路线。')));
    }

    function Section({ title, extra, className = '', children }) {
      return h('section', { className: `amc-section${className ? ` ${className}` : ''}` },
        h('div', { className: 'amc-section-head' },
          h('h2', null, title),
          extra ? h('div', { className: 'amc-section-extra' }, extra) : null),
        children);
    }

    function SpecialAugmentBuildPanel({ advisories }) {
      if (!Array.isArray(advisories) || !advisories.length) return null;
      return h('div', { className: 'amc-special-panel', 'data-testid': 'special-augment-items' },
        advisories.map((adv) => h('div', { key: adv.augmentId, className: 'amc-special-block' },
          h('div', { className: 'amc-special-head' },
            h('strong', null, `🧩 ${adv.augmentName} · 特殊适配装备`),
            h('span', { className: 'amc-special-tag' }, adv.tag)),
          h('p', { className: 'amc-special-desc' }, adv.summary),
          h('div', { className: 'amc-special-grid' },
            (adv.items || []).map((item) => h('div', {
              key: item.id,
              className: `amc-special-item${item.isComponent ? ' is-component' : ''}`,
              title: `${item.name}${item.note ? ` · ${item.note}` : ''}${typeof item.winRate === 'number' ? ` · 胜率 ${rate(item.winRate)}` : ''}`,
            },
            h(Avatar, { src: item.icon, alt: item.name, small: true }),
            h('div', { className: 'amc-special-item-copy' },
              h('div', { className: 'amc-special-item-title' },
                h('span', { className: 'amc-special-item-name' }, item.name),
                item.badge ? h('span', { className: 'amc-special-badge' }, item.badge) : null),
              h('span', { className: 'amc-special-item-note' },
                [item.note, typeof item.winRate === 'number' ? `胜率 ${rate(item.winRate)}` : ''].filter(Boolean).join(' · ')))))))));
    }

    function sameIdList(a, b) {
      if (a === b) return true;
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    const SLOT_ORDINAL_LABELS = ['第一成装', '第二成装', '第三成装', '第四成装', '第五成装', '第六成装'];

    function isBootLikeItem(item, bootIdSet) {
      if (!item) return false;
      if (bootIdSet.has(Number(item.id))) return true;
      const name = String(item.name || '');
      return /(?:靴|胫甲|之鞋|鞋)$/.test(name);
    }

    function buildTableMainSlots(build) {
      if (!build) return [];
      const seen = new Set();
      const pushUnique = (target, item) => {
        if (!item || !item.id || Number(item.id) <= 0) return;
        const key = Number(item.id);
        if (seen.has(key)) return;
        seen.add(key);
        target.push(item);
      };
      const out = [];
      if (Array.isArray(build.fullBuildOrder) && build.fullBuildOrder.length) {
        for (const item of build.fullBuildOrder) pushUnique(out, item);
        return out.slice(0, 6);
      }
      for (const item of build.coreItems || []) pushUnique(out, item);
      if (Array.isArray(build.boots) && build.boots.length) pushUnique(out, build.boots[0]);
      for (const item of build.laterItems || []) {
        if (out.length >= 6) break;
        pushUnique(out, item);
      }
      return out.slice(0, 6);
    }

    function BuildOrderTable({ build, liveInv = null }) {
      if (!build) return null;
      const starters = (build.starters || []).filter((item) => item && Number(item.id) > 0);
      const mainSlots = liveInv?.currentOrder ?? buildTableMainSlots(build);
      const bootIdSet = new Set((build.boots || []).map((b) => Number(b?.id)).filter((id) => id > 0));
      const altBoots = (liveInv?.completedBootsOwned?.length || build.noBoots ? [] : (build.boots || [])).slice(1).filter((b) => b && Number(b.id) > 0);
      const ownedIds = new Set(
        [...(liveInv?.completedOwned || []), ...(liveInv?.startersOwned || [])]
          .map((x) => Number(x?.id ?? x))
          .filter((id) => id > 0),
      );
      if (!starters.length && !mainSlots.length) {
        return h('div', { className: 'amc-empty' }, build.selectionNote || '样本不足，暂无稳定出装顺序。');
      }
      const rows = [];
      starters.forEach((item, idx) => {
        rows.push({
          key: `starter-${item.id}-${idx}`,
          stageLabel: starters.length === 1 || idx === 0 ? '出门装' : `出门装 ${idx + 1}`,
          isStarter: true,
          isBoot: false,
          item,
          owned: ownedIds.has(Number(item.id)),
        });
      });
      mainSlots.forEach((item, idx) => {
        rows.push({
          key: `main-${item.id}-${idx}`,
          stageLabel: SLOT_ORDINAL_LABELS[idx] || `第${idx + 1}件`,
          isStarter: false,
          isBoot: isBootLikeItem(item, bootIdSet),
          item,
          owned: ownedIds.has(Number(item.id)),
        });
      });
      return h('div', { className: 'amc-build-table-wrap' },
        h('table', { className: 'amc-build-table', 'data-testid': 'build-order-table' },
          h('thead', null,
            h('tr', null,
              h('th', { className: 'amc-build-stage-col' }, '出装阶段'),
              h('th', null, '推荐装备'))),
          h('tbody', null,
            rows.map((r) => h('tr', { key: r.key, className: r.isStarter ? 'is-starter' : '' },
              h('td', { className: 'amc-build-stage-col' },
                h('span', { className: 'amc-stage-text' }, r.stageLabel),
                r.isBoot ? h('span', { className: 'amc-boot-pill' }, '鞋') : null),
              h('td', null,
                h('div', { className: 'amc-build-item-cell' },
                  h(Avatar, { src: r.item.icon, alt: r.item.name, small: true }),
                  h('span', { className: 'amc-build-item-name', title: r.item.name }, r.item.name),
                  r.item.drivenBy ? h('span', { className: 'amc-driven-pill', title: r.item.driverReason || `受「${r.item.drivenBy}」驱动` }, `⚡ ${r.item.drivenBy}`) : null,
                  h('span', { className: 'amc-build-item-meta' },
                    r.owned ? h('span', { className: 'amc-owned-badge' }, '已持有') : null,
                    typeof r.item.winRate === 'number' ? h('span', { className: 'amc-muted' }, `胜率 ${rate(r.item.winRate)}`) : null))))))),
        altBoots.length
          ? h('p', { className: 'amc-alt-boots-note' }, `备选鞋子：${altBoots.map((b) => b.name).join(' / ')}`)
          : null);
    }

    function BuildCard({ build, emptyText, title }) {
      if (!build) return h('div', { className: 'amc-empty' }, emptyText || '暂无构筑数据。');
      const hasAny = build.fullBuildOrder?.length || build.coreItems?.length || build.starters?.length || build.boots?.length || build.laterItems?.length;
      if (!hasAny && !build.specialAugmentBuilds?.length) return h('div', { className: 'amc-empty' }, build.selectionNote || emptyText || '样本不足，暂无稳定路线。');
      const liveInv = build.liveInventory || null;
      const row = (label, items) => items?.length ? h('div', { className: 'amc-build-row' },
        h('span', { className: 'amc-build-label' }, label),
        h('div', { className: 'amc-chip-wrap' }, items.map((item, index) => h(ItemChip, { key: `${item.id}-${index}`, item })))) : null;
      return h('div', { className: 'amc-build' },
        h('div', { className: 'amc-build-head' },
          h('strong', null, title || build.source || '推荐构筑'),
          typeof build.winRate === 'number' ? h('span', { className: 'amc-muted' }, `路线胜率 ${rate(build.winRate)} · 路线样本 ${compactNumber(build.sampleCount)}`) : null),
        h(SpecialAugmentBuildPanel, { advisories: build.specialAugmentBuilds }),
        liveInv ? h('div', { className: 'amc-dynamic-note' },
          `局内实时进度：已成型 ${liveInv.completedBuildCount}/${liveInv.maxBuildSlots}`
          + (liveInv.ignoredTrinketsAndConsumables?.length ? ` · 已忽略饰品/消耗品 ${liveInv.ignoredTrinketsAndConsumables.length} 件` : '')
          + (liveInv.startersOwned?.length ? ` · 出门装 ${liveInv.startersOwned.length} 件未计入成装` : '')
          + (liveInv.sellStarterHint ? ` · ${liveInv.sellStarterHint}` : '')) : null,
        build.orderAdjustments?.length ? h('ul', { className: 'amc-reasons' },
          build.orderAdjustments.map((msg, idx) => h('li', { key: idx, className: 'amc-synergy' }, msg))) : null,
        liveInv?.nextItems?.length ? row('待购', liveInv.nextItems) : null,
        build.fullBuildOrder?.length ? row('6格', liveInv?.currentOrder ?? build.fullBuildOrder) : null,
        row('出门', build.starters), row('顺序', build.coreItems), row('鞋子', build.boots), row('后续', build.laterItems),
        build.starters?.[0]?.sampleCount ? h('p', { className: 'amc-muted amc-small' }, `出门组合样本 ${compactNumber(build.starters[0].sampleCount)} · 胜率 ${rate(build.starters[0].winRate)}`) : null,
        build.selectionNote ? h('p', { className: 'amc-muted amc-small' }, build.selectionNote) : null);
    }

    function ChampionRow({ row, assetsBase, selected, inTeam, teamFull, onSelect, onQueue, onToggleTeam }) {
      const fullTooltip = `${inTeam ? '[队友已选] ' : ''}${row.name}${row.title ? ` · ${row.title}` : ''}（胜率 ${rate(row.winRate)} · 选取 ${rate(row.pickRate)} · 样本 ${compactNumber(row.sampleCount)}）`;
      return h('div', {
        className: `amc-champ-row${selected ? ' is-selected' : ''}${inTeam ? ' is-teammate' : ''}`,
        'data-champion-id': row.id,
        'data-teammate': inTeam ? '1' : undefined,
      },
        h('button', {
          type: 'button',
          className: 'amc-champ-main',
          onClick: () => onSelect?.(row),
          title: fullTooltip,
        },
          h(Avatar, { src: asset(assetsBase, row.icon), alt: row.name, className: 'amc-avatar-row' }),
          h('span', { className: 'amc-champ-copy' },
            h('span', { className: 'amc-champ-name-line' },
              h('strong', null, row.name),
              row.title ? h('span', { className: 'amc-champ-alias' }, row.title) : null),
            h('span', { className: 'amc-champ-meta' },
              h(TierBadge, { tier: row.tier }),
              h('span', { className: 'amc-win' }, rate(row.winRate)),
              h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·'),
              h('span', { className: 'amc-muted', title: '全局选取率' }, rate(row.pickRate)),
              h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·'),
              h('span', { className: 'amc-muted', title: '统计样本' }, compactNumber(row.sampleCount))))),
        h('div', { className: 'amc-champ-row-btns' },
          onToggleTeam
            ? h('button', {
              type: 'button',
              className: `amc-pill-micro${inTeam ? ' is-team' : ''}`,
              disabled: !inTeam && teamFull,
              title: inTeam ? '从模拟队友中移除' : (teamFull ? '已满 4 名队友' : '加入模拟队友阵容以测试补位推荐'),
              'aria-label': inTeam ? '移除模拟队友' : '加入模拟队友',
              onClick: () => onToggleTeam(row),
            }, inTeam ? '队✓' : '+队')
            : null,
          onQueue
            ? h('button', {
              type: 'button',
              className: 'amc-pill-micro amc-pill-queue',
              title: '加入候选备选席',
              'aria-label': '加入候选',
              onClick: () => onQueue(row),
            }, '+选')
            : null));
    }

    const RARITY_GROUPS = [
      { key: 'prismatic', label: '棱彩', fullLabel: '棱彩海克斯' },
      { key: 'gold', label: '黄金', fullLabel: '黄金海克斯' },
      { key: 'silver', label: '白银', fullLabel: '白银海克斯' },
    ];

    function extractUniqueReasons(row) {
      const reasons = Array.isArray(row?.reasons) ? row.reasons : [];
      return reasons.filter((reason) => {
        const text = String(reason || '').trim();
        if (!text) return false;
        if (text.startsWith('排序分是启发式比较分')) return false;
        if (text === '当前三选一' || text === '当前四选一') return false;
        if (/^(?:AramHex\(|OP\.GG|跨站参考\s*AramHex)/.test(text)) return false;
        if (row?.transmuteAnalysis && text.startsWith('🎲 ')) return false;
        return true;
      });
    }

    function formatExternalMetrics(row) {
      const ext = row?.externalReference;
      if (!ext) return [];
      const items = [];
      if (ext.aramHex && Number.isFinite(ext.aramHex.winRate)) {
        const lift = Number(ext.aramHex.liftPct) || 0;
        const sign = lift >= 0 ? '+' : '';
        items.push({
          key: 'ah',
          title: `AramHex（${ext.aramHex.bandLabel || '同分段'}）胜率 ${ext.aramHex.winRate.toFixed(1)}%，较英雄基准 ${sign}${lift.toFixed(1)}pp，样本 ${ext.aramHex.games} 局`,
          text: `AH ${ext.aramHex.winRate.toFixed(1)}% (${sign}${lift.toFixed(1)}pp · ${compactNumber(ext.aramHex.games)})`,
        });
      }
      if (ext.opgg && Number.isFinite(ext.opgg.performance)) {
        items.push({
          key: 'op',
          title: `OP.GG 综合指数 ${ext.opgg.performance.toFixed(1)}${ext.opgg.downweightedForHigh ? '（高分段模式自动降权）' : ''}`,
          text: `OP ${ext.opgg.performance.toFixed(1)}`,
        });
      }
      return items;
    }

    function AugmentRow({ row, compact = false, showRarityBadge = false, onOffered, onPicked, onBuild, offered, picked, selected }) {
      const uniqueReasons = extractUniqueReasons(row);
      const extMetrics = formatExternalMetrics(row);
      const scoreText = Number.isFinite(row.rankingScore) ? row.rankingScore.toFixed(1) : '—';
      const titleTip = `${row.name}（排序分 ${scoreText} · 原始 ${rate(row.winRate)} · 选取 ${rate(row.pickRate)} · 样本 ${compactNumber(row.sampleCount)}）`;

      if (compact) {
        return h('div', {
          className: `amc-aug-row is-compact${selected ? ' is-selected' : ''}`,
          'data-augment-id': row.id,
          'data-rarity': row.rarity || 'unknown',
        },
          h('div', { className: 'amc-aug-compact-top' },
            h(Avatar, { src: row.icon, alt: row.name, className: 'amc-avatar-row' }),
            h('span', { className: 'amc-aug-compact-name', title: titleTip }, row.name),
            h(TierBadge, { tier: row.tier }),
            h('span', { className: 'amc-win amc-aug-compact-score', title: '多源融合排序分（说明见列表底部）' }, scoreText)),
          h('div', { className: 'amc-aug-compact-stats' },
            h('span', { title: '主源原始胜率' }, `原始 ${rate(row.winRate)}`),
            h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·'),
            h('span', { title: '选取率' }, `选 ${rate(row.pickRate)}`),
            h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·'),
            h('span', { title: '有效样本局数' }, compactNumber(row.sampleCount))),
          extMetrics.length ? h('div', { className: 'amc-aug-ext-line' },
            extMetrics.map((m, idx) => h(React.Fragment, { key: m.key },
              idx > 0 ? h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·') : null,
              h('span', { title: m.title }, m.text)))) : null,
          row.transmuteAnalysis ? h('div', { className: `amc-transmute-badge is-compact is-${row.transmuteAnalysis.verdict}`, title: row.transmuteAnalysis.summary },
            h('strong', null, `🎲 ${row.transmuteAnalysis.verdictLabel}`),
            h('span', null, ` · ${row.transmuteAnalysis.beatProbPct.toFixed(0)}% 池均 ${row.transmuteAnalysis.expectedRankingScore.toFixed(1)}`)) : null,
          row.specialAdvisory ? h('div', { className: 'amc-special-inline is-compact' },
            `🧩 ${(row.specialAdvisory.items || []).slice(0, 3).map((i) => i.name).join(' / ')}`) : null,
          row.synergyBonus ? h('div', { className: 'amc-synergy is-compact' }, `联动 ${row.synergyBonus > 0 ? '+' : ''}${(row.synergyBonus * 100).toFixed(2)}%`) : null,
          uniqueReasons.length ? h('ul', { className: 'amc-reasons is-compact' }, uniqueReasons.slice(0, 2).map((reason, index) => h('li', { key: `${reason}-${index}` }, reason))) : null,
          h('div', { className: 'amc-aug-actions is-compact' },
            h('button', { type: 'button', className: `amc-mini-button is-compact${offered ? ' is-on' : ''}`, onClick: () => onOffered(row) }, offered ? '候选✓' : '候选'),
            h('button', { type: 'button', className: `amc-mini-button is-compact${picked ? ' is-on' : ''}`, onClick: () => onPicked(row) }, picked ? '已选✓' : '已选'),
            h('button', { type: 'button', className: 'amc-mini-button is-compact amc-mini-primary', disabled: row.hasStageData === false, title: row.hasStageData === false ? '该英雄此阶段暂无样本' : '预览该海克斯构筑', onClick: () => onBuild(row) }, '构筑')));
      }

      return h('div', {
        className: `amc-aug-row${selected ? ' is-selected' : ''}`,
        'data-augment-id': row.id,
        'data-rarity': row.rarity || 'unknown',
      },
        h('div', { className: 'amc-aug-main' },
          h(Avatar, { src: row.icon, alt: row.name }),
          h('div', { className: 'amc-aug-copy' },
            h('div', { className: 'amc-aug-title' },
              h('strong', null, row.name),
              h(TierBadge, { tier: row.tier }),
              showRarityBadge ? h('span', { className: `amc-rarity amc-rarity-${row.rarity || 'unknown'}` }, RARITY_LABELS[row.rarity] || row.rarity || '未知') : null),
            h('div', { className: 'amc-aug-meta' },
              h('span', { className: 'amc-win', title: '多源融合排序分（说明见列表底部）' }, `排序分 ${scoreText}`),
              h('span', { className: 'amc-muted', title: '主源原始胜率' }, `原始 ${rate(row.winRate)}`),
              h('span', { className: 'amc-muted', title: '选取率' }, `选取 ${rate(row.pickRate)}`),
              h('span', { className: 'amc-muted', title: '有效样本局数' }, `样本 ${compactNumber(row.sampleCount)}`)),
            extMetrics.length ? h('div', { className: 'amc-aug-ext-line' },
              extMetrics.map((m, idx) => h(React.Fragment, { key: m.key },
                idx > 0 ? h('span', { className: 'amc-meta-dot', 'aria-hidden': true }, '·') : null,
                h('span', { title: m.title }, m.text)))) : null,
            row.transmuteAnalysis ? h('div', { className: `amc-transmute-badge is-${row.transmuteAnalysis.verdict}` },
              h('strong', null, `🎲 ${row.transmuteAnalysis.verdictLabel}`),
              h('span', null, ` · 胜率估 ${row.transmuteAnalysis.beatProbPct.toFixed(0)}% · 池 ${row.transmuteAnalysis.poolSize} 项（均分 ${row.transmuteAnalysis.expectedRankingScore.toFixed(1)} · S/A ${row.transmuteAnalysis.highTierShare.toFixed(0)}%）`),
              row.transmuteAnalysis.topHits?.length ? h('span', { className: 'amc-transmute-hits' }, ` · 大奖：${row.transmuteAnalysis.topHits.slice(0, 3).map((t) => t.name).join(' / ')}`) : null) : null,
            row.specialAdvisory ? h('div', { className: 'amc-special-inline' },
              `🧩 特殊换装参考（不改原六神装）：${(row.specialAdvisory.items || []).slice(0, 4).map((i) => i.name).join(' / ')}`) : null,
            row.synergyBonus ? h('div', { className: 'amc-synergy' }, `联动调整 ${row.synergyBonus > 0 ? '+' : ''}${(row.synergyBonus * 100).toFixed(2)}%`) : null,
            uniqueReasons.length ? h('ul', { className: 'amc-reasons' }, uniqueReasons.slice(0, 3).map((reason, index) => h('li', { key: `${reason}-${index}` }, reason))) : null)),
        h('div', { className: 'amc-aug-actions' },
          h('button', { type: 'button', className: `amc-mini-button${offered ? ' is-on' : ''}`, onClick: () => onOffered(row) }, offered ? '已列入候选' : '列入候选'),
          h('button', { type: 'button', className: `amc-mini-button${picked ? ' is-on' : ''}`, onClick: () => onPicked(row) }, picked ? '已选' : '标记已选'),
          h('button', { type: 'button', className: 'amc-mini-button amc-mini-primary', disabled: row.hasStageData === false, title: row.hasStageData === false ? '该英雄此阶段暂无样本，不能基于全阶段数据伪造候选构筑' : '', onClick: () => onBuild(row) }, '看构筑')));
    }

    // BEGIN MANUAL AUGMENT PICKER (pure helpers are regression tested)
    function normalizeAugmentSearch(value) {
      return String(value ?? '').toLowerCase().normalize('NFKC').replace(/[\s\p{P}\p{S}]+/gu, '');
    }

    function searchAugmentCatalog(catalog, query) {
      const q = normalizeAugmentSearch(query);
      if (!q) return [];
      return catalog.map((row) => {
        const name = normalizeAugmentSearch(row.name);
        const slug = normalizeAugmentSearch(row.slug);
        const id = String(row.id);
        const score = name === q || id === q || slug === q ? 0
          : name.startsWith(q) ? 1 : name.includes(q) || slug.includes(q) ? 2 : 9;
        return { row, score };
      }).filter((item) => item.score < 9)
        .sort((a, b) => a.score - b.score || a.row.name.localeCompare(b.row.name, 'zh-CN') || a.row.id - b.row.id)
        .map((item) => item.row);
    }

    function updatePickedAugments(current, nextId, replaceId = null) {
      const ids = [...new Set(current.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
      const id = Number(nextId);
      const old = replaceId == null || replaceId === '' ? null : Number(replaceId);
      if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, ids, error: '海克斯编号无效。' };
      if (old !== null && !ids.includes(old)) return { ok: false, ids, error: '原海克斯已不在已选列表，请重新选择替换对象。' };
      if (ids.includes(id) && id !== old) return { ok: false, ids, error: '这个海克斯已经在已选列表里，不会重复添加。' };
      if (old !== null) return { ok: true, ids: ids.map((item) => item === old ? id : item) };
      if (ids.length >= 6) return { ok: false, ids, error: '已选列表已有 6 个。若发生质变，请先选择要替换的原海克斯。' };
      return { ok: true, ids: [...ids, id] };
    }
    // END MANUAL AUGMENT HELPERS

    function ManualAugmentPicker({ catalog, picked, assetsBase, onPick, loading, onRetry }) {
      const [search, setSearch] = React.useState('');
      const [replaceId, setReplaceId] = React.useState('');
      const [message, setMessage] = React.useState('');
      const [failed, setFailed] = React.useState(false);
      const byId = React.useMemo(() => new Map(catalog.map((row) => [row.id, row])), [catalog]);
      const results = React.useMemo(() => searchAugmentCatalog(catalog, search), [catalog, search]);
      React.useEffect(() => {
        if (replaceId && !picked.includes(Number(replaceId))) setReplaceId('');
      }, [picked, replaceId]);

      const choose = (row) => {
        const result = onPick(row, replaceId ? Number(replaceId) : null);
        setFailed(!result.ok);
        if (!result.ok) { setMessage(result.error); return; }
        const oldName = replaceId ? byId.get(Number(replaceId))?.name || `#${replaceId}` : '';
        setMessage(replaceId ? `已将「${oldName}」替换为「${row.name}」，后续推荐将按新列表重新计算。`
          : `已添加「${row.name}」到当前已选，后续推荐将重新计算。`);
        setReplaceId('');
      };

      return h('div', { className: 'amc-manual-picker', 'data-testid': 'manual-augment-picker' },
        h('div', { className: 'amc-pick-label-row' }, h('h3', null, '手动补录 / 质变替换'), h('button', { type: 'button', className: 'amc-text-button', disabled: loading, onClick: onRetry }, loading ? '加载中…' : '重新加载词库')),
        h('p', { className: 'amc-manual-help' }, '识别失败可直接搜索补录。发生质变时，在下方选择原海克斯，再搜索实际获得的名称进行替换。只修改助手记录，不操作游戏。'),
        h('label', { className: 'amc-manual-label' },
          h('span', null, '添加方式'),
          h('select', {
            'aria-label': '添加或替换已选海克斯',
            value: replaceId,
            onChange: (event) => { setReplaceId(event.target.value); setMessage(''); },
          },
            h('option', { value: '' }, '添加到当前已选'),
            picked.map((id) => h('option', { key: id, value: String(id) }, `替换：${byId.get(id)?.name || `#${id}`}`)))),
        h('label', { className: 'amc-manual-label' },
          h('span', null, '搜索全部海克斯'),
          h('input', {
            type: 'search',
            'aria-label': '搜索全部海克斯',
            placeholder: '输入海克斯名字或关键词，例如：冲拳、质变',
            value: search,
            onChange: (event) => { setSearch(event.target.value); setMessage(''); },
          })),
        loading ? h('p', { className: 'amc-manual-help' }, '正在加载海克斯词库…')
          : !catalog.length ? h('p', { className: 'amc-manual-help' }, '海克斯词库未加载，请检查网络后重新打开应用。')
          : !normalizeAugmentSearch(search) ? h('p', { className: 'amc-manual-help' }, `在完整词库 ${catalog.length} 项中搜索，不受当前英雄、阶段或推荐排名限制。`)
          : h('div', null,
            h('p', { className: 'amc-manual-help' }, results.length ? `找到 ${results.length} 项${results.length > 20 ? '，显示前 20 项；可继续输入缩小范围' : ''}` : '没有匹配的名称，请尝试部分名称或游戏内完整名称。'),
            h('div', { className: 'amc-manual-results' }, results.slice(0, 20).map((row) => {
              const already = picked.includes(row.id) && row.id !== Number(replaceId);
              const full = !replaceId && picked.length >= MAX_PICKED_AUGMENTS && !already;
              return h('div', { key: row.id, className: 'amc-manual-result', 'data-augment-id': row.id },
                h(Avatar, { src: asset(assetsBase, row.icon), alt: row.name, small: true }),
                h('div', { className: 'amc-manual-result-copy' },
                  h('strong', null, row.name),
                  h('span', { className: 'amc-muted amc-small' }, `${RARITY_LABELS[row.rarity] || row.rarity || '未知品质'} · #${row.id}`)),
                h('button', {
                  type: 'button',
                  className: 'amc-mini-button amc-mini-primary',
                  disabled: already || full || Number(replaceId) === row.id,
                  title: full ? '列表已满，请先在添加方式里选择替换对象' : '',
                  onClick: () => choose(row),
                }, already || Number(replaceId) === row.id ? '已在列表' : full ? '请先选择替换' : replaceId ? '替换为此项' : '添加到已选'));
            }))),
        message ? h('p', { className: `amc-manual-feedback${failed ? ' is-error' : ''}`, role: 'status' }, message) : null);
    }

    function LivePill({ live }) {
      const phase = live?.phase || 'offline';
      const labels = { offline: '客户端未连接', 'champ-select': '选人阶段', 'in-game': '对局中', lobby: '客户端已连接', unknown: '等待客户端' };
      return h('span', { className: `amc-live-pill amc-live-${phase}` },
        h('span', { className: 'amc-live-dot', 'aria-hidden': true }),
        labels[phase] || phase);
    }

    function clearAllStoredPicks() {
      try {
        const keys = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(STORAGE_PREFIX)) keys.push(key);
        }
        for (const key of keys) window.localStorage.removeItem(key);
      } catch { /* storage may be unavailable */ }
    }

    function TransmuteQuickResolver({ pending, catalog, picked, assetsBase, tierMap, onResolve, onDismiss }) {
      const [query, setQuery] = React.useState('');
      const [rarityOverride, setRarityOverride] = React.useState('target');
      const [group, setGroup] = React.useState('all');
      const [chosen, setChosen] = React.useState([]);

      React.useEffect(() => {
        setQuery('');
        setRarityOverride('target');
        setGroup('all');
        setChosen([]);
      }, [pending?.sourceId]);

      const needCount = Math.max(1, Number(pending?.drawCount) || 1);
      const targetRarities = rarityOverride === 'all' ? ['silver', 'gold', 'prismatic'] : (pending?.targetRarities || ['silver', 'gold', 'prismatic']);
      const candidates = React.useMemo(() => {
        if (!pending) return [];
        return searchTransmuteCandidates(catalog, query, {
          targetRarities,
          pickedIds: pending.mode === 'replace-all' ? [] : picked,
          excludeMeta: true,
          mode: pending.mode,
          letterGroup: group,
          tierMap,
          limit: 48,
        });
      }, [pending, catalog, query, targetRarities, picked, group, tierMap]);
      if (!pending) return null;

      const toggleItem = (row) => {
        if (needCount === 1) {
          onResolve(pending, [row.id]);
          return;
        }
        const next = chosen.includes(row.id)
          ? chosen.filter((id) => id !== row.id)
          : [...chosen, row.id].slice(0, needCount);
        setChosen(next);
        if (next.length >= needCount) {
          onResolve(pending, next);
        }
      };

      const rarityLabelText = pending.targetRarities?.length === 1
        ? (RARITY_LABELS[pending.targetRarities[0]] || pending.targetRarities[0])
        : '全部品质';
      const byId = new Map(catalog.map((r) => [r.id, r]));

      return h('div', { className: 'amc-transmute-panel', 'data-testid': 'transmute-quick-resolver' },
        h('div', { className: 'amc-transmute-head' },
          h('strong', null, `⚡「${pending.sourceName}」已选 — 请选择实际获得的${needCount > 1 ? ` ${needCount} 个` : ''}${rarityLabelText}海克斯`),
          h('button', { type: 'button', className: 'amc-text-button', onClick: () => onDismiss(pending.sourceId) }, '暂不替换')),
        h('p', { className: 'amc-manual-help' }, '支持中文、拼音首字母（如 mscq / ghnx）或 ID 快搜。点击下方卡片即可原位替换并实时重排出装顺序。'),
        needCount > 1 ? h('div', { className: 'amc-transmute-selected' },
          h('span', { className: 'amc-small' }, `已选 ${chosen.length}/${needCount}：`),
          chosen.map((id) => h('span', { key: id, className: 'amc-pick-chip' },
            byId.get(id)?.name || `#${id}`,
            h('button', { type: 'button', onClick: () => setChosen((prev) => prev.filter((x) => x !== id)) }, '×'))),
          chosen.length > 0 ? h('button', { type: 'button', className: 'amc-mini-button amc-mini-primary', onClick: () => onResolve(pending, chosen) }, '立即确认替换') : null) : null,
        h('div', { className: 'amc-transmute-filters' },
          h('button', { type: 'button', className: `amc-mini-button${rarityOverride === 'target' ? ' is-on' : ''}`, onClick: () => setRarityOverride('target') }, `仅${rarityLabelText}`),
          h('button', { type: 'button', className: `amc-mini-button${rarityOverride === 'all' ? ' is-on' : ''}`, onClick: () => setRarityOverride('all') }, '全部品质'),
          ['all', 'recommended', 'A-G', 'H-N', 'O-T', 'U-Z'].map((g) => h('button', {
            key: g, type: 'button', className: `amc-mini-button${group === g ? ' is-on' : ''}`, onClick: () => setGroup(g),
          }, g === 'all' ? '全部' : g === 'recommended' ? 'S/A强卡' : g))),
        h('input', {
          type: 'search',
          className: 'amc-transmute-input',
          'aria-label': '搜索质变结果海克斯',
          placeholder: '输入名称或拼音首字母，如：ghnx / 钢化你心 / mscq',
          value: query,
          onChange: (event) => setQuery(event.target.value),
        }),
        h('div', { className: 'amc-transmute-grid' },
          candidates.length ? candidates.map((row) => {
            const isSel = chosen.includes(row.id);
            return h('button', {
              key: row.id,
              type: 'button',
              className: `amc-transmute-card${isSel ? ' is-selected' : ''}`,
              'data-transmute-id': row.id,
              onClick: () => toggleItem(row),
            },
            h(Avatar, { src: asset(assetsBase, row.icon), alt: row.name, small: true }),
            h('span', { className: 'amc-transmute-card-copy' },
              h('strong', null, row.name),
              h('span', { className: 'amc-muted amc-small' }, `${RARITY_LABELS[row.rarity] || ''}${row.tier ? ` · ${row.tier}` : ''}${Number.isFinite(row.winRate) ? ` · ${row.winRate.toFixed(1)}%` : ''}`)));
          }) : h('p', { className: 'amc-muted amc-small' }, '未找到匹配海克斯，可尝试切换“全部品质”或更换关键词。')));
    }

    function Panel() {
      const [tab, setTab] = React.useState('champions');
      const [dataset, setDataset] = React.useState('high');
      const [champions, setChampions] = React.useState([]);
      const [augments, setAugments] = React.useState([]);
      const [augmentCatalog, setAugmentCatalog] = React.useState([]);
      const [catalogLoading, setCatalogLoading] = React.useState(true);
      const [catalogReload, setCatalogReload] = React.useState(0);
      const [pickedLoadedFor, setPickedLoadedFor] = React.useState(null);
      const [augmentsByStage, setAugmentsByStage] = React.useState({});
      const [assetsBase, setAssetsBase] = React.useState('');
      const [version, setVersion] = React.useState('');
      const [dataDate, setDataDate] = React.useState('');
      const [sourceReceipt, setSourceReceipt] = React.useState(null);
      const [live, setLive] = React.useState(null);
      const [liveError, setLiveError] = React.useState('');
      const [candidateIds, setCandidateIds] = React.useState([]);
      const [teamIds, setTeamIds] = React.useState([]);
      const [selectedChampionId, setSelectedChampionId] = React.useState(null);
      const [stage, setStage] = React.useState(1);
      const [picked, setPicked] = React.useState([]);
      const [offered, setOffered] = React.useState([]);
      const [previewAugmentId, setPreviewAugmentId] = React.useState(null);
      const [rarityFocus, setRarityFocus] = React.useState('all');
      const [recommendation, setRecommendation] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [query, setQuery] = React.useState('');
      const [showAllCandidates, setShowAllCandidates] = React.useState(false);
      const [scanning, setScanning] = React.useState(false);
      const [scanMessage, setScanMessage] = React.useState('');
      const [ocrBusy, setOcrBusy] = React.useState(false);
      const [ocrRestarting, setOcrRestarting] = React.useState(false);
      const [ocrMessage, setOcrMessage] = React.useState('');
      const ocrNeedsRestart = React.useRef(false);
      const [manualTeamMode, setManualTeamMode] = React.useState(false);
      const [offlineStatus, setOfflineStatus] = React.useState(null);
      const [offlineUpdating, setOfflineUpdating] = React.useState(false);
      const [offlineMessage, setOfflineMessage] = React.useState('');
      const [dataMode, setDataMode] = React.useState('');
      const [alwaysOnTop, setAlwaysOnTop] = React.useState(false);
      const [wcoActive, setWcoActive] = React.useState(false);
      const [isAdmin, setIsAdmin] = React.useState(true);
      const [elevating, setElevating] = React.useState(false);
      const [aboutOpen, setAboutOpen] = React.useState(false);
      const [themeMode, setThemeMode] = React.useState(() => {
        try {
          const saved = window.localStorage.getItem('aram-mayhem-coach:theme');
          return saved === 'light' || saved === 'dark' || saved === 'system' ? saved : 'system';
        } catch { return 'system'; }
      });
      React.useEffect(() => {
        const root = document.documentElement;
        if (themeMode === 'system') root.removeAttribute('data-theme');
        else root.setAttribute('data-theme', themeMode);
        try { window.localStorage.setItem('aram-mayhem-coach:theme', themeMode); } catch { /* ignore */ }
        const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
        const syncNativeTheme = () => {
          const dark = themeMode === 'dark' || (themeMode === 'system' && Boolean(mq?.matches));
          postApi('window-action', { action: 'sync-theme', dark }).catch(() => {});
        };
        syncNativeTheme();
        if (themeMode === 'system' && mq?.addEventListener) {
          mq.addEventListener('change', syncNativeTheme);
          return () => mq.removeEventListener('change', syncNativeTheme);
        }
      }, [themeMode]);
      React.useEffect(() => {
        let alive = true;
        api('window-state').then((res) => {
          if (!alive || !res?.ok) return;
          setAlwaysOnTop(Boolean(res.alwaysOnTop));
          setWcoActive(Boolean(res.wco));
          if (typeof res.isAdmin === 'boolean') setIsAdmin(res.isAdmin);
        }).catch(() => {});
        return () => { alive = false; };
      }, []);
      const relaunchAsAdmin = async () => {
        if (elevating) return;
        setElevating(true);
        try {
          const res = await postApi('window-action', { action: 'relaunch-admin' });
          if (res?.alreadyAdmin) setIsAdmin(true);
          else if (!res?.ok && res?.error) setResetMessage(res.error);
        } catch (err) {
          setResetMessage(err?.message || '管理员提权已取消');
        } finally {
          setElevating(false);
        }
      };
      const toggleWindowPin = async () => {
        try {
          const res = await postApi('window-action', { action: 'toggle-pin' });
          if (res?.ok) setAlwaysOnTop(Boolean(res.alwaysOnTop));
        } catch { /* ignore in browser preview */ }
      };
      const triggerWindowReload = () => {
        postApi('window-action', { action: 'reload' }).catch(() => window.location.reload());
      };
      const triggerWindowZoom = (direction) => {
        postApi('window-action', { action: 'zoom', direction }).catch(() => {});
      };
      const loadedPickedKey = React.useRef(null);
      const sessionEpoch = React.useRef(0);
      const liveRequest = React.useRef(0);
      const latestLivePhase = React.useRef('');
      const pauseLineupFor = React.useRef('');
      const [resetKey, setResetKey] = React.useState(0);
      const [resetMessage, setResetMessage] = React.useState('');
      const [overlayEnabled, setOverlayEnabled] = React.useState(() => {
        try {
          const saved = window.localStorage.getItem('aram-mayhem-coach:overlay-enabled');
          return saved === null ? true : saved === '1';
        } catch {
          return true;
        }
      });
      const [autoRefreshEnabled, setAutoRefreshEnabled] = React.useState(true);
      const [edgeSide, setEdgeSide] = React.useState('right');
      const [overlayMessage, setOverlayMessage] = React.useState('');
      const lastSyncedRevision = React.useRef(0);
      const lastHandledAutoResetSeq = React.useRef(0);
      const mirroredSession = React.useRef(null);
      const [pendingTransmute, setPendingTransmute] = React.useState(null);
      const [autoResetMessage, setAutoResetMessage] = React.useState('');
      const scrollRoot = React.useRef(null);
      const onlineLoadedHeroRef = React.useRef('');
      const lastLiveChampionId = React.useRef(null);
      const lastAutoTabPhase = React.useRef('offline');

      const applyAutoReset = (payload) => {
        const seq = Number(payload?.autoResetSeq) || 0;
        if (seq <= lastHandledAutoResetSeq.current) return false;
        lastHandledAutoResetSeq.current = seq;
        sessionEpoch.current++;
        setScanning(false);
        setOcrBusy(false);
        setBusy(false);
        clearAllStoredPicks();
        loadedPickedKey.current = payload?.currentChampionId || null;
        onlineLoadedHeroRef.current = '';
        lastLiveChampionId.current = payload?.currentChampionId || null;
        setPicked([]);
        setOffered([]);
        setStage(1);
        setPreviewAugmentId(null);
        setPendingTransmute(null);
        setRecommendation(null);
        if (payload?.phase === 'in-game') {
          lastAutoTabPhase.current = 'in-game';
          setTab('build');
        } else {
          lastAutoTabPhase.current = payload?.phase || 'lobby';
          setTab('champions');
        }
        if (payload?.phase === 'lobby') {
          setCandidateIds([]);
          setTeamIds([]);
          setSelectedChampionId(null);
          setPickedLoadedFor(null);
        } else if (payload?.currentChampionId) {
          setSelectedChampionId(payload.currentChampionId);
          setPickedLoadedFor(payload.currentChampionId);
        }
        const reason = payload?.lastAutoReset?.reason || '检测到新对局，已自动清空旧数据';
        setAutoResetMessage(`✓ ${reason}`);
        setResetMessage(`✓ ${reason}`);
        return true;
      };

      const acceptLive = (payload) => {
        setLive(payload);
        setLiveError('');
        latestLivePhase.current = payload.phase;
        if (applyAutoReset(payload)) {
          pauseLineupFor.current = '';
        }
        const paused = pauseLineupFor.current;
        if (paused) {
          // Keep the cleared state while the previous game is still reported.
          if (payload.phase === paused || !['lobby', 'offline', 'champ-select', 'in-game'].includes(payload.phase)) return;
          // A brief connection failure is not evidence that the match ended.
          if (payload.phase === 'offline') return;
          pauseLineupFor.current = '';
        }
        const nextPhase = String(payload.phase || 'offline');
        const prevTabPhase = lastAutoTabPhase.current;
        if (nextPhase === 'champ-select' && prevTabPhase !== 'champ-select') {
          lastAutoTabPhase.current = 'champ-select';
          setTab('champions');
        } else if (nextPhase === 'in-game' && prevTabPhase !== 'in-game') {
          lastAutoTabPhase.current = 'in-game';
          setTab('build');
        } else if (nextPhase === 'lobby') {
          if (prevTabPhase === 'in-game') setTab('champions');
          lastAutoTabPhase.current = 'lobby';
        }
        if (Array.isArray(payload.team) && (payload.phase === 'champ-select' || payload.team.length > 0)) {
          const otherTeammates = payload.team
            .filter((member) => !member.isLocal && member.championId && (!payload.currentChampionId || member.championId !== payload.currentChampionId))
            .map((member) => member.championId)
            .slice(0, 4);
          setManualTeamMode(false);
          setTeamIds((cur) => (sameIdList(cur, otherTeammates) ? cur : otherTeammates));
        }
        if (payload.phase === 'champ-select' && Array.isArray(payload.candidates)) {
          const nextCandidates = payload.candidates.map((row) => row.id);
          setCandidateIds((cur) => (sameIdList(cur, nextCandidates) ? cur : nextCandidates));
        } else if (payload.candidates?.length) {
          const nextCandidates = payload.candidates.map((row) => row.id);
          setCandidateIds((cur) => (sameIdList(cur, nextCandidates) ? cur : nextCandidates));
        }
        const liveChampId = Number(payload.currentChampionId) || null;
        const prevLiveChampId = lastLiveChampionId.current;
        if (liveChampId) {
          lastLiveChampionId.current = liveChampId;
          const liveChanged = liveChampId !== prevLiveChampId;
          if (liveChanged || payload.phase === 'in-game') {
            setSelectedChampionId((cur) => (cur === liveChampId ? cur : liveChampId));
          } else {
            setSelectedChampionId((cur) => (cur || liveChampId));
          }
        } else if (payload.phase === 'lobby' || payload.phase === 'offline') {
          lastLiveChampionId.current = null;
        }
      };

      const returnToStart = () => {
        sessionEpoch.current++;
        liveRequest.current++;
        const phase = latestLivePhase.current;
        if (phase === 'in-game' || phase === 'champ-select') pauseLineupFor.current = phase;
        if (selectedChampionId) {
          try { window.localStorage.removeItem(`${STORAGE_PREFIX}${selectedChampionId}`); } catch { /* storage may be unavailable */ }
        }
        loadedPickedKey.current = null;
        onlineLoadedHeroRef.current = '';
        lastLiveChampionId.current = null;
        lastAutoTabPhase.current = 'offline';
        setPickedLoadedFor(null);
        setTab('champions');
        setCandidateIds([]);
        setTeamIds([]);
        setSelectedChampionId(null);
        setStage(1);
        setPicked([]);
        setOffered([]);
        setPreviewAugmentId(null);
        setPendingTransmute(null);
        setAutoResetMessage('');
        setRecommendation(null);
        setBusy(false);
        setError('');
        setQuery('');
        setShowAllCandidates(false);
        setScanning(false);
        setScanMessage('');
        setOcrBusy(false);
        setOcrRestarting(false);
        setOcrMessage('');
        setManualTeamMode(false);
        ocrNeedsRestart.current = false;
        setResetKey((key) => key + 1); // Unmount the monitor, cancelling pending scans.
        setResetMessage('本局记录已清空，已返回英雄与阵容。');
        postApi('session', { championId: null, stage: 1, picked: [], offered: [], source: 'ui' }).catch(() => {});
        scrollRoot.current?.scrollTo(0, 0);
      };

      const championById = React.useMemo(() => new Map(champions.map((row) => [row.id, row])), [champions]);
      const augmentById = React.useMemo(() => new Map([...augments, ...augmentCatalog].map((row) => [row.id, row])), [augments, augmentCatalog]);
      const selectedChampion = selectedChampionId ? championById.get(selectedChampionId) : null;

      React.useEffect(() => {
        let alive = true;
        api('offline-status').then((res) => {
          if (alive && res?.offline) setOfflineStatus(res.offline);
        }).catch(() => {});
        return () => { alive = false; };
      }, []);

      const refreshOfflineSnapshot = async () => {
        if (offlineUpdating) return;
        setOfflineUpdating(true);
        setOfflineMessage('正在后台拉取全英雄离线表单…');
        try {
          const res = await postApi('offline-refresh', {});
          if (res?.offline) setOfflineStatus(res.offline);
          setOfflineMessage(`✓ 离线表单已更新：v${res?.offline?.version || ''} · ${res?.offline?.championCount || 0} 英雄`);
        } catch (err) {
          setOfflineMessage(`更新失败（继续使用现有离线表单）：${err.message || err}`);
        } finally {
          setOfflineUpdating(false);
        }
      };

      React.useEffect(() => {
        let alive = true;
        let onlineCatalogReady = false;
        setError('');
        const applyData = (championPayload, augmentPayload, isOffline) => {
          if (!alive) return;
          setChampions(championPayload.rows || []);
          setAugments(augmentPayload.rows || []);
          setAugmentsByStage(augmentPayload.stages || {});
          setAssetsBase(championPayload.assetsBase || augmentPayload.assetsBase || '');
          setVersion(championPayload.version || augmentPayload.version || '');
          setDataDate(championPayload.dataDate || augmentPayload.dataDate || '');
          setSourceReceipt(championPayload.provenance || null);
          if (isOffline) setDataMode('offline-instant');
          else setDataMode(championPayload.offlineFallback ? 'offline-fallback' : 'online');
        };

        // 1) Instant local offline paint (zero wait), never overwriting an already-finished online payload.
        Promise.all([api('champions', { dataset, fast: '1' }), api('augments', { dataset, fast: '1' })])
          .then(([cFast, aFast]) => {
            if (alive && !onlineCatalogReady && cFast.rows?.length) applyData(cFast, aFast, true);
          })
          .catch(() => {});

        // 2) Background online calibration (falls back silently if offline)
        Promise.all([api('champions', { dataset }), api('augments', { dataset })])
          .then(([championPayload, augmentPayload]) => {
            onlineCatalogReady = true;
            applyData(championPayload, augmentPayload, false);
          })
          .catch((err) => {
            if (!alive) return;
            setChampions((cur) => {
              if (!cur.length) setError(err.message || String(err));
              return cur;
            });
          });
        return () => { alive = false; };
      }, [dataset]);

      React.useEffect(() => {
        let alive = true;
        async function tick() {
          const request = ++liveRequest.current;
          try {
            const payload = await api('live');
            if (alive && request === liveRequest.current) acceptLive(payload);
          } catch (err) {
            if (alive && request === liveRequest.current) setLiveError(err.message || String(err));
          }
        }
        tick();
        const timer = setInterval(tick, 4500);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      React.useEffect(() => {
        let alive = true;
        setCatalogLoading(true);
        // Paint offline catalog immediately, then refresh online in background.
        api('augment-catalog', { fast: '1' }).then((payload) => {
          if (!alive || !payload.catalog?.length) return;
          setAugmentCatalog(payload.catalog);
          setAssetsBase((current) => current || payload.assetsBase || '');
          setCatalogLoading(false);
        }).catch(() => {});
        api('augment-catalog').then((payload) => {
          if (!alive) return;
          if (payload.catalog?.length) setAugmentCatalog(payload.catalog);
          setAssetsBase((current) => current || payload.assetsBase || '');
        }).catch(() => { /* Keep offline catalog if already loaded. */ })
          .finally(() => { if (alive) setCatalogLoading(false); });
        return () => { alive = false; };
      }, [catalogReload]);

      // Sync UI state -> main-process overlay session.
      React.useEffect(() => {
        const mirrored = mirroredSession.current;
        mirroredSession.current = null;
        if (mirrored && mirrored.championId === (selectedChampionId || null)
            && mirrored.stage === stage && mirrored.dataset === dataset
            && mirrored.overlayEnabled === overlayEnabled && mirrored.autoRefreshEnabled === autoRefreshEnabled
            && mirrored.edgeSide === edgeSide && sameIdList(mirrored.picked, picked)
            && sameIdList(mirrored.offered, offered)) return;
        postApi('session', {
          championId: selectedChampionId || null,
          dataset,
          stage,
          picked,
          offered,
          overlayEnabled,
          autoRefreshEnabled,
          edgeSide,
          source: 'ui',
        }).then((res) => {
          if (res?.session?.revision) lastSyncedRevision.current = Math.max(lastSyncedRevision.current, res.session.revision);
        }).catch(() => {});
      }, [selectedChampionId, dataset, stage, picked, offered, overlayEnabled, autoRefreshEnabled, edgeSide]);

      // Poll main-process overlay session so in-game auto OCR / reroll / auto-confirm sync back to UI.
      React.useEffect(() => {
        let alive = true;
        const timer = setInterval(() => {
          api('session').then((res) => {
            if (!alive || !res?.session) return;
            const s = res.session;
            if (s.revision > lastSyncedRevision.current) {
              lastSyncedRevision.current = s.revision;
              mirroredSession.current = s;
              if (s.autoResetSeq > lastHandledAutoResetSeq.current) {
                applyAutoReset({
                  autoResetSeq: s.autoResetSeq,
                  lastAutoReset: s.lastAutoReset,
                  currentChampionId: s.championId,
                  phase: s.livePhase || (s.championId ? 'in-game' : 'lobby'),
                });
              } else {
                if (Array.isArray(s.offered)) setOffered((cur) => (sameIdList(cur, s.offered) ? cur : s.offered));
                if (Array.isArray(s.picked)) setPicked((cur) => (sameIdList(cur, s.picked) ? cur : s.picked));
                if (Number.isFinite(s.stage)) setStage((cur) => (cur === s.stage ? cur : s.stage));
              }
              setPendingTransmute(s.pendingTransmute || null);
              if (typeof s.autoRefreshEnabled === 'boolean') setAutoRefreshEnabled(s.autoRefreshEnabled);
              if (s.edgeSide === 'left' || s.edgeSide === 'right') setEdgeSide(s.edgeSide);
            }
          }).catch(() => {});
        }, live?.phase === 'in-game' && overlayEnabled ? 650 : 2000);
        return () => { alive = false; clearInterval(timer); };
      }, [live?.phase, overlayEnabled]);

      const recognizeAugments = async ({ forceRestart = false } = {}) => {
        if (ocrBusy || ocrRestarting) return;
        const epoch = sessionEpoch.current;
        const shouldRestart = Boolean(forceRestart || ocrNeedsRestart.current);
        setOcrBusy(true);
        setOcrMessage(shouldRestart ? '正在重启 OCR 引擎并截屏识别…' : '正在截屏识别…');
        let timer;
        try {
          const payload = await Promise.race([
            api('ocr', shouldRestart ? { restart: '1' } : {}),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('识别请求超时，可点击“重启 OCR”恢复')), 22000); }),
          ]);
          ocrNeedsRestart.current = false;
          if (epoch !== sessionEpoch.current) return;
          const matches = payload.matches || [];
          const totalSlots = payload.layoutCount || (matches.length >= 4 ? 4 : 3);
          if (matches.length) {
            setOffered(matches.slice(0, MAX_OFFERED_AUGMENTS).map((match) => match.id));
            const source = payload.capture === 'screen' ? '屏幕' : '游戏窗口';
            setOcrMessage(`识别到 ${matches.length}/${totalSlots} 张：${matches.map((match) => match.name).join(' / ')}（${source}${payload.ms ? `，${payload.ms}ms` : ''}）`);
          } else {
            setOcrMessage(payload.note || '没有识别到海克斯名称。请让卡牌完整显示，并优先使用无边框窗口模式。');
          }
        } catch (err) {
          ocrNeedsRestart.current = true;
          if (epoch === sessionEpoch.current) setOcrMessage(`识别失败：${err.message || err}（下次点击将自动重启 OCR，也可点右侧“重启 OCR”）`);
        } finally {
          clearTimeout(timer);
          setOcrBusy(false);
        }
      };

      const restartOcrWorker = async () => {
        if (ocrRestarting || ocrBusy) return;
        setOcrRestarting(true);
        setOcrMessage('正在清理旧进程并冷启动 Windows OCR 引擎…');
        let timer;
        try {
          const res = await Promise.race([
            postApi('ocr-restart', {}),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('重启超时，请检查系统是否安装中文 OCR 语言包')), 20000); }),
          ]);
          ocrNeedsRestart.current = false;
          const lang = res?.screen?.language || '已就绪';
          setOcrMessage(`✓ OCR 引擎已重启就绪（${lang}），现在可以再次识别。`);
        } catch (err) {
          ocrNeedsRestart.current = true;
          setOcrMessage(`识别失败：OCR 重启失败（${err.message || err}）`);
        } finally {
          clearTimeout(timer);
          setOcrRestarting(false);
        }
      };

      const rescanClient = async () => {
        if (scanning) return;
        const epoch = sessionEpoch.current;
        const request = ++liveRequest.current;
        setScanning(true);
        setScanMessage('');
        try {
          const payload = await api('live', { refresh: '1' });
          if (epoch !== sessionEpoch.current) return;
          if (request === liveRequest.current) acceptLive(payload);
          setScanMessage(payload.phase === 'offline'
            ? '仍未找到客户端：确认游戏客户端已启动，或通过环境变量 LOL_COACH_LOCKFILE 指定 lockfile 路径。'
            : `已连接：${payload.note || payload.phase}`);
        } catch (err) {
          if (epoch === sessionEpoch.current) setScanMessage(`查找失败：${err.message || err}`);
        } finally {
          if (epoch === sessionEpoch.current) setScanning(false);
        }
      };

      React.useEffect(() => {
        if (!selectedChampionId) return;
        if (loadedPickedKey.current === selectedChampionId) return;
        // Invalidate any pending OCR/game scan/recommendation captured for the old hero.
        sessionEpoch.current++;
        setRecommendation(null);
        setBusy(false);
        // Old-hero OCR finally blocks are intentionally epoch-guarded; reset its
        // button state here so switching heroes cannot leave OCR stuck disabled.
        setOcrBusy(false);
        setOcrMessage('');
        setError('');
        loadedPickedKey.current = selectedChampionId;
        let stored = [];
        // Never resurrect stale saved augments when actively in champion select or lobby.
        if (latestLivePhase.current === 'champ-select' || latestLivePhase.current === 'lobby') {
          try { window.localStorage.removeItem(`${STORAGE_PREFIX}${selectedChampionId}`); } catch { /* ignore */ }
          stored = [];
        } else {
          try {
            const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${selectedChampionId}`);
            stored = raw ? JSON.parse(raw) : [];
          } catch { stored = []; }
        }
        setPicked(Array.isArray(stored) ? [...new Set(stored.map(Number).filter((id) => Number.isFinite(id) && id > 0))] : []);
        setPickedLoadedFor(selectedChampionId);
        setOffered([]);
        setPreviewAugmentId(null);
        setPendingTransmute(null);
      }, [selectedChampionId]);

      React.useEffect(() => {
        if (!selectedChampionId || pickedLoadedFor !== selectedChampionId) return;
        try {
          window.localStorage.setItem(`${STORAGE_PREFIX}${selectedChampionId}`, JSON.stringify(picked));
        } catch { /* storage may be unavailable */ }
      }, [picked, selectedChampionId, pickedLoadedFor]);

      const pickedKey = picked.join(',');
      const offeredKey = offered.join(',');
      const candidatesKey = candidateIds.join(',');
      const teamKey = teamIds.join(',');
      const inventoryKey = live?.phase === 'in-game' && Number(live.currentChampionId) === Number(selectedChampionId)
        ? JSON.stringify(live.localItems || []) : '[]';
      const enemyKey = live?.phase === 'in-game' && Number(live.currentChampionId) === Number(selectedChampionId)
        ? JSON.stringify((live.enemy || []).map(p => p.items || [])) : '[]';

      React.useEffect(() => {
        let alive = true;
        const epoch = sessionEpoch.current;
        const current = () => alive && epoch === sessionEpoch.current;
        const heroDatasetKey = JSON.stringify([selectedChampionId, dataset, stage, pickedKey, offeredKey, inventoryKey, enemyKey]);
        const hasOnlineForHero = onlineLoadedHeroRef.current === heroDatasetKey;
        const reqKey = JSON.stringify({ champion: selectedChampionId || null, stage, picked, offered, candidates: candidateIds, team: teamIds, dataset });
        const baseParams = {
          champion: selectedChampionId || '',
          stage,
          picked: pickedKey,
          offered: offeredKey,
          candidates: candidatesKey,
          team: teamKey,
          dataset,
          live: '0',
          liveItems: inventoryKey, enemyItems: enemyKey,
        };
        let fastRendered = false;
        let onlineResolved = false;

        // Pass 1: 0ms instant offline snapshot ONLY on first load / hero or dataset switch.
        // Never downgrade already-calibrated online recommendations back to offline mid-match.
        if (!hasOnlineForHero) {
          api('recommend', { ...baseParams, fast: '1' })
            .then((fastPayload) => {
              if (!current() || onlineResolved) return;
              fastRendered = true;
              setRecommendation({ ...fastPayload, __requestKey: reqKey, __championId: selectedChampionId || null, __dataset: dataset });
              setDataMode('offline-instant');
            })
            .catch(() => {});
        }

        // Pass 2: Background online calibration (ARAMKit + AramHex + OP.GG + single-augments).
        const timer = setTimeout(async () => {
          if (!current()) return;
          if (!fastRendered && !hasOnlineForHero) setBusy(true);
          setError('');
          try {
            const payload = await api('recommend', baseParams);
            if (!current()) return;
            onlineResolved = true;
            onlineLoadedHeroRef.current = heroDatasetKey;
            setRecommendation({ ...payload, __requestKey: reqKey, __championId: selectedChampionId || null, __dataset: dataset });
            setDataMode(payload.dataSourceMode || 'online');
          } catch (err) {
            if (current() && !fastRendered && !hasOnlineForHero) setError(err.message || String(err));
          } finally {
            if (current()) setBusy(false);
          }
        }, 180);
        return () => { alive = false; clearTimeout(timer); };
      }, [selectedChampionId, stage, pickedKey, offeredKey, candidatesKey, teamKey, dataset, inventoryKey, enemyKey]);

      const filteredChampions = React.useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return champions;
        return champions.filter((row) =>
          row.name.toLowerCase().includes(q)
          || String(row.slug || '').toLowerCase().includes(q)
          || String(row.riotId || '').toLowerCase().includes(q)
          || String(row.id) === q);
      }, [champions, query]);

      const candidateSet = new Set(candidateIds);
      const teamSet = new Set(teamIds);
      const hasCandidatePool = candidateIds.length > 0 || (live?.phase === 'champ-select' && teamIds.length > 0);
      const candidateRows = showAllCandidates
        ? filteredChampions
        : (hasCandidatePool ? champions.filter((row) => candidateSet.has(row.id) || teamSet.has(row.id)) : []);
      const defaultTopRows = React.useMemo(() => {
        const pickedTeam = new Set(teamIds);
        return champions.filter((row, idx) => idx < 30 || pickedTeam.has(row.id));
      }, [champions, teamKey]);

      const addCandidate = (row) => {
        setCandidateIds((current) => current.includes(row.id) ? current : [...current, row.id]);
        setSelectedChampionId((current) => current || row.id);
        setQuery('');
      };

      const toggleSimulatedTeammate = (row) => {
        setManualTeamMode(true);
        setTeamIds((current) => {
          if (current.includes(row.id)) return current.filter((id) => id !== row.id);
          if (current.length >= 4) return current;
          return [...current, row.id];
        });
      };

      const maybeTriggerTransmute = (nextPicked, prevPicked) => {
        const added = nextPicked.filter((id) => !prevPicked.includes(id));
        const catalogMap = Object.fromEntries(augmentCatalog.map((row) => [String(row.id), row]));
        for (const id of added) {
          const pending = buildPendingTransmute(id, catalogMap, nextPicked);
          if (pending) {
            setPendingTransmute(pending);
            return;
          }
        }
        if (pendingTransmute && !nextPicked.includes(pendingTransmute.sourceId)) {
          setPendingTransmute(null);
        }
      };

      const manuallyPick = (row, replaceId) => {
        if (!augmentById.has(row.id)) return { ok: false, error: '词库中找不到这个海克斯，请刷新后重试。' };
        const result = updatePickedAugments(picked, row.id, replaceId);
        if (result.ok) {
          maybeTriggerTransmute(result.ids, picked);
          setPicked(result.ids);
        }
        return result;
      };

      const resolveTransmute = (pending, targetIds) => {
        const res = resolveTransmutePick({
          picked,
          sourceId: pending.sourceId,
          targetIds,
          mode: pending.mode,
          maxPicked: MAX_PICKED_AUGMENTS,
        });
        if (!res.ok) {
          setError(res.error || '质变替换失败');
          return;
        }
        setPicked(res.ids);
        setPendingTransmute(null);
        const names = targetIds.map((id) => augmentById.get(id)?.name || `#${id}`).join(' + ');
        setResetMessage(`✓ 已完成质变替换：${pending.sourceName} → ${names}，出装顺序已实时更新`);
        postApi('resolve-transmute', { sourceId: pending.sourceId, targetIds, mode: pending.mode }).catch(() => {});
      };

      const dismissTransmute = (sourceId) => {
        setPendingTransmute(null);
        postApi('resolve-transmute', { sourceId, dismiss: true }).catch(() => {});
      };

      const openTransmuteForId = (id) => {
        const catalogMap = Object.fromEntries(augmentCatalog.map((row) => [String(row.id), row]));
        const def = getTransmuteDefinition(id, catalogMap[String(id)] || {});
        if (!def) return;
        const count = def.mode === 'replace-all' ? Math.max(1, picked.length) : (def.drawCount || 1);
        setPendingTransmute({
          sourceId: id,
          sourceName: augmentById.get(id)?.name || `#${id}`,
          kind: def.kind,
          mode: def.mode,
          drawCount: count,
          targetRarities: [...def.targetRarities],
          shortLabel: def.shortLabel,
        });
      };

      const toggleOffered = (row) => {
        setOffered((current) => {
          if (current.includes(row.id)) return current.filter((id) => id !== row.id);
          if (current.length < MAX_OFFERED_AUGMENTS) return [...current, row.id];
          return [...current.slice(1), row.id];
        });
      };
      const togglePicked = (row) => {
        setPicked((current) => {
          const next = current.includes(row.id)
            ? current.filter((id) => id !== row.id)
            : (current.length < MAX_PICKED_AUGMENTS ? [...current, row.id] : current);
          maybeTriggerTransmute(next, current);
          return next;
        });
      };

      const toggleOverlay = async (checked) => {
        setOverlayEnabled(checked);
        try { window.localStorage.setItem('aram-mayhem-coach:overlay-enabled', checked ? '1' : '0'); } catch { /* ignore */ }
        setOverlayMessage(checked ? '已开启：仅进入游戏对局后自动出现，桌面与选人阶段自动隐藏；可点“桌面预览”查看效果。' : '已关闭局内悬浮窗。');
        await postApi('overlay-action', { action: 'set-enabled', enabled: checked }).catch(() => {});
      };

      const previewOverlay = async () => {
        setOverlayMessage('正在桌面预览 4 海克斯卡顶悬浮框（3.5 秒，不遮挡牌面）…');
        await postApi('overlay-action', { action: 'preview', durationMs: 3500 }).catch((err) => {
          setOverlayMessage(`预览失败：${err.message || err}`);
        });
      };

      const requestKey = JSON.stringify({ champion: selectedChampionId || null, stage, picked, offered, candidates: candidateIds, team: teamIds, dataset });
      const currentRecommendation = recommendation?.__requestKey === requestKey
        ? recommendation
        : (recommendation && recommendation.__championId === (selectedChampionId || null) && recommendation.__dataset === dataset
          ? recommendation
          : null);
      const augmentResult = currentRecommendation?.augmentRecommendation;
      const recommendedAugments = augmentResult?.recommended || [];
      const recommendedByRarity = React.useMemo(() => {
        const grouped = augmentResult?.recommendedByRarity;
        if (grouped) {
          return {
            prismatic: grouped.prismatic || [],
            gold: grouped.gold || [],
            silver: grouped.silver || [],
          };
        }
        return {
          prismatic: recommendedAugments.filter((row) => row.rarity === 'prismatic'),
          gold: recommendedAugments.filter((row) => row.rarity === 'gold'),
          silver: recommendedAugments.filter((row) => row.rarity === 'silver'),
        };
      }, [augmentResult, recommendedAugments]);
      const allVisibleAugments = React.useMemo(() => {
        const map = new Map();
        for (const row of recommendedAugments) map.set(row.id, row);
        for (const g of RARITY_GROUPS) {
          for (const row of recommendedByRarity[g.key] || []) {
            if (!map.has(row.id)) map.set(row.id, row);
          }
        }
        return [...map.values()];
      }, [recommendedAugments, recommendedByRarity]);
      const hasRarityRows = RARITY_GROUPS.some((g) => (recommendedByRarity[g.key] || []).length > 0);
      const toggleRarityFocus = (rarity) => setRarityFocus((cur) => (cur === rarity ? 'all' : rarity));
      const aramHexBand = React.useMemo(() => {
        const srcBand = augmentResult?.multiSource?.sources?.find((s) => s.id === 'aramhex')?.scope;
        if (srcBand) return srcBand;
        const firstRef = allVisibleAugments.find((r) => r?.externalReference?.aramHex?.bandLabel)?.externalReference?.aramHex?.bandLabel;
        return firstRef || (dataset === 'high' ? '高分段' : '全分段');
      }, [augmentResult, allVisibleAugments, dataset]);
      const teamAnalysis = currentRecommendation?.teamAnalysis;
      const championRecommendation = currentRecommendation?.championRecommendation || teamAnalysis?.candidates || [];
      const guide = currentRecommendation?.guide?.champion?.id === selectedChampionId ? currentRecommendation.guide : null;
      const pickedBuildId = pickedLoadedFor === selectedChampionId ? picked.at(-1) ?? null : null;
      const buildIsCurrent = Boolean(guide && pickedLoadedFor === selectedChampionId && augmentResult
        && (augmentResult.selectedAugmentId ?? null) === pickedBuildId);
      const selectedBuild = buildIsCurrent ? augmentResult.selectedBuild : null;
      const buildNote = pickedBuildId && selectedBuild && !selectedBuild.augmentSpecific && !selectedBuild.drivingAugmentIds?.length
        ? `「${augmentResult.selectedAugmentName}」暂无专属出装样本，以下是英雄通用出装。`
        : pickedBuildId && selectedBuild && selectedBuild.multiAugmentDriven
          ? `已综合全部 ${picked.length} 个已选海克斯驱动流派与实时顺序调整。`
          : pickedBuildId && selectedBuild ? '已根据本局海克斯核对购买顺序。'
            : selectedBuild ? '尚未记录已选海克斯，以下是英雄通用出装。' : '';
      const buildTitle = selectedBuild?.source || (selectedBuild?.augmentSpecific ? `已选 · ${augmentResult.selectedAugmentName}` : '英雄通用');
      const buildEmpty = selectedChampionId ? '等待当前英雄和已选海克斯的出装数据…' : '请先选择英雄。';
      const preview = guide && previewAugmentId !== null ? allVisibleAugments.find((row) => row.id === previewAugmentId) : null;

      const stageRows = (augmentsByStage[String(stage)] || augments).slice(0, 80);
      const searchRows = query.trim()
        ? filteredChampions.slice(0, 40)
        : (showAllCandidates ? candidateRows : (candidateRows.length ? candidateRows : defaultTopRows));

      const dataModeLabel = dataMode === 'offline-instant'
        ? '⚡ 本地秒开'
        : dataMode === 'offline-fallback'
          ? '📦 离线保底'
          : dataMode === 'online'
            ? '● 在线校准'
            : '';

      const tabs = h('nav', { className: 'amc-tabs amc-side-nav', role: 'tablist', 'aria-label': '海斗教练功能' },
        [
          ['champions', '英雄与阵容', 'M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z'],
          ['augments', '海克斯', 'M12 2.8L20 7v10l-8 4.2L4 17V7l8-4.2z'],
          ['build', '出装', 'M14.5 17.5L3 6V3h3l11.5 11.5M13 19l6-6M16 16l4 4'],
        ].map(([key, label, iconD]) => h('button', {
          key,
          type: 'button',
          role: 'tab',
          'aria-selected': tab === key,
          className: `amc-tab${tab === key ? ' is-on' : ''}`,
          onClick: () => setTab(key),
        },
        h(SvgIcon, { pathD: iconD, size: 15, strokeWidth: 1.9 }),
        h('span', null, label))));

      const brandCrest = h('svg', {
        viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('path', { d: 'M12 2.4L19.6 6.8v10.4L12 21.6 4.4 17.2V6.8L12 2.4z' }),
      h('path', { d: 'M12 6.6L16 9v6l-4 2.4L8 15V9l4-2.4z', fill: 'rgba(255,255,255,0.22)' }),
      h('circle', { cx: 12, cy: 12, r: 1.7, fill: 'currentColor', stroke: 'none' }));

      const sidebar = h('aside', { className: 'amc-sidebar' },
        h('div', { className: 'amc-side-brand' },
          h('span', { className: 'amc-brand-mark', 'aria-hidden': true }, brandCrest),
          h('div', { className: 'amc-side-brand-copy' },
            h('div', { className: 'amc-side-brand-title' },
              h('h1', null, '海斗教练'),
              h('span', { className: 'amc-brand-ver' }, `v${APP_VERSION}`)),
            h('div', { className: 'amc-no-drag' }, h(LivePill, { live })))),
        tabs,
        h('div', { className: 'amc-side-group' },
          h('span', { className: 'amc-side-label' }, '数据分段'),
          h('div', { className: 'amc-segment amc-side-segment', role: 'group', 'aria-label': '数据分段' },
            ['all', 'high'].map((value) => h('button', {
              key: value,
              type: 'button',
              className: `amc-segment-button${dataset === value ? ' is-on' : ''}`,
              onClick: () => setDataset(value),
              title: value === 'high' ? 'ARAMKit high 数据口径；其具体 MMR 阈值未公开。' : 'ARAMKit all 全样本口径。',
            }, value === 'all' ? '全分段' : '高分段'))),
          h('button', {
            type: 'button',
            className: `amc-scan-button amc-side-action${scanning ? ' is-busy' : ''}`,
            onClick: rescanClient,
            disabled: scanning,
          }, scanning ? '正在查找…' : '重新查找客户端'),
          h('button', {
            type: 'button',
            className: 'amc-reset-button amc-side-action',
            onClick: returnToStart,
          }, '结束本局，返回初始状态'),
          scanMessage ? h('span', { className: 'amc-side-hint' }, scanMessage) : null,
          resetMessage ? h('span', { className: 'amc-side-hint', role: 'status' }, resetMessage) : null,
          liveError ? h('span', { className: 'amc-side-hint is-error' }, liveError) : null),
        h('div', { className: 'amc-side-footer' },
          h('div', { className: 'amc-offline-chip', title: offlineStatus?.available ? `本地离线表单：${offlineStatus.source === 'user-cache' ? '已更新缓存' : '内置'} v${offlineStatus.version}（${offlineStatus.championCount}英雄，${(offlineStatus.sizeBytes / 1024 / 1024).toFixed(2)} MB）` : '尚未加载离线表单' },
            h('span', { className: 'amc-offline-text' },
              offlineStatus?.available ? `离线库 v${offlineStatus.version}` : '在线模式',
              dataModeLabel ? h('em', { className: `amc-mode-dot is-${dataMode || 'online'}` }, ` · ${dataModeLabel}`) : null),
            h('button', {
              type: 'button',
              className: 'amc-offline-mini-btn',
              disabled: offlineUpdating,
              title: '从 ARAMKit 更新本地全英雄离线表单',
              onClick: refreshOfflineSnapshot,
            }, offlineUpdating ? '…' : '⟳')),
          h('div', { className: 'amc-side-theme-row' },
            h('div', { className: 'amc-theme-switch', role: 'group', 'aria-label': '外观主题' },
              [
                ['light', '浅色', 'M12 3v2m0 14v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M3 12h2m14 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41M12 8a4 4 0 100 8 4 4 0 000-8z'],
                ['dark', '深色', 'M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z'],
                ['system', '跟随系统', 'M4 5h16a1 1 0 011 1v10a1 1 0 01-1 1H4a1 1 0 01-1-1V6a1 1 0 011-1zm4 15h8m-4-3v3'],
              ].map(([mode, title, d]) => h('button', {
                key: mode,
                type: 'button',
                className: `amc-theme-btn${themeMode === mode ? ' is-on' : ''}`,
                title: `外观：${title}`,
                'aria-label': `外观：${title}`,
                onClick: () => setThemeMode(mode),
              }, h(SvgIcon, { pathD: d, size: 13, strokeWidth: 1.9 })))),
            version ? h('span', { className: 'amc-version', title: `ARAMKit 游戏数据版本 v${version}` }, `数据 v${version}`) : null)));

      const championTab = h('div', { className: 'amc-columns amc-columns-champs' },
        h('div', { className: 'amc-column' },
          h(Section, {
            title: '候选英雄',
            className: 'amc-section-compact',
            extra: h('button', {
              type: 'button',
              className: 'amc-text-button',
              onClick: () => setShowAllCandidates((value) => !value),
            }, showAllCandidates ? '只看备选席' : '浏览全部英雄'),
          },
            h('label', { className: 'amc-search' },
              h('span', { className: 'amc-visually-hidden' }, '搜索英雄'),
              h('input', {
                value: query,
                placeholder: '搜索英雄名 / 英文名 / ID',
                onChange: (event) => setQuery(event.target.value),
              })),
            !candidateRows.length && !query
              ? h('div', { className: 'amc-empty' }, '还没有备选席数据。点“浏览全部英雄”或搜索英雄。')
              : null,
            h('div', { className: 'amc-list' }, searchRows.map((row) => h(ChampionRow, {
              key: row.id,
              row,
              assetsBase,
              selected: row.id === selectedChampionId,
              inTeam: teamIds.includes(row.id),
              teamFull: teamIds.length >= 4,
              onSelect: (pickedRow) => setSelectedChampionId(pickedRow.id),
              onQueue: addCandidate,
              onToggleTeam: toggleSimulatedTeammate,
            }))))),

        h('div', { className: 'amc-column amc-column-wide' },
          selectedChampion
            ? h(Section, {
              title: `${selectedChampion.name} · 当前选择`,
              extra: h('div', { className: 'amc-section-extra' },
                guide?.positioning?.tacticalRole ? h('span', { className: 'amc-pos-badge' }, guide.positioning.tacticalRole) : null,
                h('span', { className: 'amc-muted amc-small' }, `样本 ${compactNumber(selectedChampion.sampleCount)}`)),
            },
              h('div', { className: 'amc-hero-overview-grid' },
                h('div', { className: 'amc-hero-left' },
                  h('div', { className: 'amc-champion-summary' },
                    h(Avatar, { src: asset(assetsBase, selectedChampion.icon), alt: selectedChampion.name }),
                    h('div', null,
                      h('div', { className: 'amc-name-row' },
                        h('strong', { className: 'amc-hero-name-lg' }, selectedChampion.name),
                        h(TierBadge, { tier: selectedChampion.tier }),
                        h('span', { className: 'amc-win amc-win-lg' }, rate(selectedChampion.winRate))),
                      h('p', { className: 'amc-muted' }, `${selectedChampion.title || ''} · ${(selectedChampion.roles || []).join(' / ')}`),
                      h('p', { className: 'amc-muted' }, guide?.positioning?.damageLabel ? `${guide.positioning.damageLabel} · 选取 ${rate(selectedChampion.pickRate)}` : `全局选取率 ${rate(selectedChampion.pickRate)}`),
                      h('p', { className: 'amc-muted amc-small' }, `蓝方 ${rate(selectedChampion.blueWinRate)} / 红方 ${rate(selectedChampion.redWinRate)}`))),
                  h('div', { className: 'amc-action-row' },
                    h('button', { type: 'button', className: 'amc-button', onClick: () => setTab('augments') }, '看这个英雄的海克斯'),
                    h('button', { type: 'button', className: 'amc-button amc-button-ghost', onClick: () => setTab('build') }, '看通用出装'))),
                h(HeroQuickLoadout, { guide, loading: busy })))
            : null,

          h(Section, {
            title: '阵容诊断与补位（仅检测其余 4 名队友）',
            extra: h('div', { className: 'amc-section-extra' },
              h('span', { className: 'amc-count-pill' }, `已检测 ${teamAnalysis?.teammateCount ?? teamIds.length}/4 名队友`),
              (teamAnalysis?.teammateCount ?? 0) > 0
                ? h('span', { className: 'amc-muted amc-small' }, `队友均胜率 ${rate(teamAnalysis.teamAverageWinRate)}`)
                : null,
              manualTeamMode && teamIds.length
                ? h('button', { type: 'button', className: 'amc-text-button', onClick: () => { setTeamIds([]); setManualTeamMode(false); } }, '清空模拟队友')
                : null),
          },
            teamAnalysis
              ? h('div', null,
                h('div', { className: 'amc-stat-grid' },
                  h(Stat, {
                    label: 'AD 输出', value: teamAnalysis.counts.adCarry ?? teamAnalysis.counts.ad,
                    hint: (teamAnalysis.counts.teammateCount ?? 0) ? '队友主力物理' : '等待队友',
                    tone: 'rose', icon: h(SvgIcon, { pathD: 'M14.5 17.5L3 6V3h3l11.5 11.5M13 19l6-6M16 16l4 4M19 21l2-2' }),
                  }),
                  h(Stat, {
                    label: 'AP 输出', value: teamAnalysis.counts.apCarry ?? teamAnalysis.counts.ap,
                    hint: (teamAnalysis.counts.teammateCount ?? 0) ? '非软辅法系输出' : '等待队友',
                    tone: 'indigo', icon: h(SvgIcon, { pathD: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' }),
                  }),
                  h(Stat, {
                    label: '稳定前排', value: teamAnalysis.counts.frontline,
                    hint: '坦克/半肉战士',
                    tone: 'amber', icon: h(SvgIcon, { pathD: 'M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z' }),
                  }),
                  h(Stat, {
                    label: '团队控制', value: teamAnalysis.counts.cc,
                    hint: '场均硬控 ≥28s',
                    tone: 'sky', icon: h(SvgIcon, { pathD: 'M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83' }),
                  }),
                  h(Stat, {
                    label: '治疗/保护', value: teamAnalysis.counts.protect,
                    hint: '有效护盾/回复',
                    tone: 'mint', icon: h(SvgIcon, { pathD: 'M12 21s-7-4.5-9-9a5 5 0 019-4 5 5 0 019 4c-2 4.5-9 9-9 9z' }),
                  })),
                teamAnalysis.fillSuggestions?.length
                  ? h('div', { className: 'amc-fill-bar', 'data-testid': 'fill-suggestions' },
                    h('span', { className: 'amc-fill-title' }, '建议你补位：'),
                    teamAnalysis.fillSuggestions.map((item, i) => h('span', { key: i, className: `amc-fill-tag is-${item.type}`, title: item.detail }, item.tag)))
                  : null,
                h('ul', { className: 'amc-note-list' }, (teamAnalysis.notes || []).map((note, index) => h('li', { key: index }, note))),
                teamAnalysis.players?.length
                  ? h('div', { className: 'amc-chip-wrap amc-team-wrap' }, teamAnalysis.players.map((player) =>
                    h('span', { key: player.id, className: 'amc-team-chip' },
                      h('div', { className: 'amc-team-chip-head' },
                        h(Avatar, { src: asset(assetsBase, player.icon), alt: player.name, small: true }),
                        h('strong', null, player.name),
                        player.winRate ? h('span', { className: 'amc-muted amc-small' }, rate(player.winRate)) : null),
                      h('span', { className: 'amc-team-chip-meta', title: player.frontlineBasis || '' },
                        `${player.damageType} · ${player.tacticalRole || player.frontlineRole || '定位未知'}${player.hasProtect ? ' · 保护' : ''}${player.hasCc ? ' · 控制' : ''}`))))
                  : h('div', { className: 'amc-empty amc-team-empty' }, '当前未读取到队友。进入选人后自动识别其余 4 名队友；离线时也可在左侧点击“+队”模拟任意 4 人阵容。'))
              : h('div', { className: 'amc-empty' }, '进入选人后自动读取其余 4 名队友。')),

          h(Section, {
            title: '推荐选择',
            extra: busy ? h('span', { className: 'amc-muted' }, '计算中…') : null,
          },
            championRecommendation.length
              ? h('div', { className: 'amc-recommend-list' }, championRecommendation.slice(0, 5).map((row, index) =>
                h('button', {
                  key: row.id,
                  type: 'button',
                  className: `amc-recommend-card${row.id === selectedChampionId ? ' is-selected' : ''}`,
                  onClick: () => setSelectedChampionId(row.id),
                },
                  h('span', { className: 'amc-rank' }, `#${index + 1}`),
                  h(Avatar, { src: asset(assetsBase, championById.get(row.id)?.icon), alt: row.name }),
                  h('span', { className: 'amc-recommend-copy' },
                    h('span', { className: 'amc-name-row' },
                      h('strong', null, row.name),
                      h(TierBadge, { tier: row.tier }),
                      h('span', { className: 'amc-win' }, rate(row.winRate))),
                    h('span', { className: 'amc-muted amc-small' }, `${(row.roles || []).join(' / ')} · 样本 ${compactNumber(row.sampleCount)}`),
                    row.reasons?.length ? h('span', { className: 'amc-reason-line' }, row.reasons.join(' · ')) : null))))
              : h('div', { className: 'amc-empty' }, '等待候选英雄或客户端数据。'))));

      const pickedPanel = selectedChampionId ? h(Section, { title: '已选海克斯与补录' },
        h('div', { className: 'amc-pick-block' },
          h('div', { className: 'amc-pick-label-row' },
            h('span', { className: 'amc-pick-label' }, '已经选过的海克斯（动态调整）'),
            h('button', {
              type: 'button', className: 'amc-text-button', disabled: !picked.length,
              onClick: () => { if (window.confirm('清空助手中的已选海克斯记录？不会改变游戏内选择。')) setPicked([]); },
            }, '新对局：清空已选')),
          h('p', { className: 'amc-manual-help' }, '助手按英雄保留记录。同英雄开始新对局时，请先清空上局已选。'),
          h('div', { className: 'amc-chip-wrap' }, picked.length
            ? picked.map((id) => {
              const meta = augmentById.get(id) || {};
              const tDef = getTransmuteDefinition(id, meta);
              return h('span', { key: id, className: 'amc-pick-chip amc-pick-chip-picked' },
                h('span', null, meta.name || `#${id}`),
                tDef ? h('button', {
                  type: 'button',
                  className: 'amc-transmute-chip-btn',
                  title: `点击快速选择「${meta.name}」的质变结果`,
                  onClick: () => openTransmuteForId(id),
                }, tDef.mode === 'bonus' ? '录赠卡' : '选质变') : null,
                h('button', { type: 'button', 'aria-label': '移除', onClick: () => setPicked(current => current.filter(x => x !== id)) }, '×'));
            })
            : h('span', { className: 'amc-muted amc-small' }, '选过之后在这里标记，系统会把搭配收益算进去。')),
          h(ManualAugmentPicker, {
            key: selectedChampionId, catalog: augmentCatalog, picked, assetsBase,
            onPick: manuallyPick, loading: catalogLoading,
            onRetry: () => setCatalogReload(current => current + 1),
          }))) : null;

      const currentBuildSection = h(Section, { title: '当前海克斯构筑' },
        h(BuildCard, { build: selectedBuild, title: buildTitle, emptyText: buildEmpty }),
        buildNote ? h('p', { className: 'amc-muted amc-small' }, buildNote) : null,
        preview?.itemBuild ? h('div', { className: 'amc-preview-build' },
          h('p', { className: 'amc-muted amc-small' }, `候选预览：${preview.name}（未改变已选海克斯）`),
          !preview.itemBuild.augmentSpecific ? h('p', { className: 'amc-manual-help' }, '该英雄 + 此海克斯暂无专属出装样本；以下是英雄通用出装，并非此海克斯专属构筑。') : null,
          h(BuildCard, { build: preview.itemBuild, title: `预览 · ${preview.name}${preview.itemBuild.augmentSpecific ? ' · 海克斯专属' : ' · 英雄通用'}` })) : null);

      const augFootnote = h('div', { className: 'amc-aug-footnote', 'data-testid': 'aug-footnote' },
        h('div', { className: 'amc-aug-footnote-title' }, '数据说明（全局统一口径，卡片内仅展示各自差异数据）'),
        h('ul', { className: 'amc-note-list' },
          h('li', null, h('strong', null, '评分口径：'), '绿色「排序分」为多源融合启发式比较分，不是实际胜率概率；「原始」= ARAMKit 当前分段英雄×阶段原始胜率，「选取」= 对局占比，「样本」= 有效局数。'),
          h('li', null, h('strong', null, '跨站数据：'), `「AH」= AramHex（${aramHexBand}，括号内为较该英雄基准的胜率差 pp 与局数）；「OP」= OP.GG 综合指数（${dataset === 'high' ? '全球全分段参考，高分段模式下自动降权' : '全球全分段参考'}）。`),
          h('li', null, h('strong', null, '构筑联动：'), '出装优先跟随右侧已选海克斯动态重排；点「构筑 / 看构筑」仅展示单卡预览，不会修改已选记录。')));

      const renderRarityBrowser = () => {
        if (!hasRarityRows) return null;
        const focusedGroup = RARITY_GROUPS.find((g) => g.key === rarityFocus) || null;
        return h('div', { className: 'amc-rarity-browser', 'data-testid': 'augment-rarity-browser' },
          h('div', { className: 'amc-rarity-bar', role: 'tablist', 'aria-label': '按品质筛选海克斯' },
            h('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': rarityFocus === 'all',
              className: `amc-rarity-tab${rarityFocus === 'all' ? ' is-on' : ''}`,
              onClick: () => setRarityFocus('all'),
            }, '全部三阶'),
            RARITY_GROUPS.map((g) => {
              const count = (recommendedByRarity[g.key] || []).length;
              return h('button', {
                key: g.key,
                type: 'button',
                role: 'tab',
                'aria-selected': rarityFocus === g.key,
                className: `amc-rarity-tab is-${g.key}${rarityFocus === g.key ? ' is-on' : ''}`,
                'data-rarity-tab': g.key,
                onClick: () => toggleRarityFocus(g.key),
              },
                h('span', { className: `amc-rarity-dot is-${g.key}`, 'aria-hidden': true }),
                `${g.label} (${count})`);
            })),
          focusedGroup
            ? (() => {
              const list = recommendedByRarity[focusedGroup.key] || [];
              return h('div', { className: `amc-rarity-focus-box is-${focusedGroup.key}`, 'data-testid': `rarity-focus-${focusedGroup.key}` },
                h('button', {
                  type: 'button',
                  className: `amc-rarity-col-head is-focused is-${focusedGroup.key}`,
                  onClick: () => setRarityFocus('all'),
                  title: '点击返回棱彩/黄金/白银三栏同时显示',
                },
                  h('span', { className: 'amc-rarity-head-left' },
                    h('span', { className: `amc-rarity-dot is-${focusedGroup.key}`, 'aria-hidden': true }),
                    h('strong', null, focusedGroup.fullLabel),
                    h('span', { className: 'amc-count-pill' }, `共 ${list.length} 项`)),
                  h('span', { className: 'amc-rarity-head-action' }, '← 返回全部三阶')),
                list.length
                  ? h('div', { className: 'amc-augment-list' }, list.map((row) => h(AugmentRow, {
                    key: row.id, row, compact: false, showRarityBadge: false,
                    offered: offered.includes(row.id), picked: picked.includes(row.id), selected: preview?.id === row.id,
                    onOffered: toggleOffered, onPicked: togglePicked, onBuild: (augment) => setPreviewAugmentId(augment.id),
                  })))
                  : h('div', { className: 'amc-empty' }, `当前阶段暂无${focusedGroup.label}样本。`));
            })()
            : h('div', { className: 'amc-rarity-columns', 'data-testid': 'rarity-three-columns' },
              RARITY_GROUPS.map((g) => {
                const list = recommendedByRarity[g.key] || [];
                const previewRows = list.slice(0, 8);
                return h('div', { key: g.key, className: `amc-rarity-col is-${g.key}`, 'data-rarity-col': g.key },
                  h('button', {
                    type: 'button',
                    className: `amc-rarity-col-head is-${g.key}`,
                    onClick: () => setRarityFocus(g.key),
                    title: `点击仅查看${g.fullLabel}`,
                  },
                    h('span', { className: 'amc-rarity-head-left' },
                      h('span', { className: `amc-rarity-dot is-${g.key}`, 'aria-hidden': true }),
                      h('strong', null, g.label),
                      h('span', { className: 'amc-count-pill' }, list.length)),
                    h('span', { className: 'amc-rarity-head-action' }, '仅看 ›')),
                  previewRows.length
                    ? h('div', { className: 'amc-rarity-col-list' }, previewRows.map((row) => h(AugmentRow, {
                      key: row.id, row, compact: true, showRarityBadge: false,
                      offered: offered.includes(row.id), picked: picked.includes(row.id), selected: preview?.id === row.id,
                      onOffered: toggleOffered, onPicked: togglePicked, onBuild: (augment) => setPreviewAugmentId(augment.id),
                    })))
                    : h('div', { className: 'amc-empty amc-empty-compact' }, '暂无数据'),
                  list.length > 8
                    ? h('button', {
                      type: 'button',
                      className: 'amc-rarity-more-btn',
                      onClick: () => setRarityFocus(g.key),
                    }, `展开全部 ${list.length} 项${g.label} ›`)
                    : null);
              })));
      };

      const augmentTab = h(React.Fragment, null,
        h('div', { className: 'amc-augment-layout' },
          h('div', { className: 'amc-column amc-column-wide' },
            h(Section, {
              title: selectedChampion ? `${selectedChampion.name} · 第 ${stage} 阶段海克斯` : '海克斯推荐',
              extra: h('div', { className: 'amc-stage-tabs', role: 'group', 'aria-label': '海克斯阶段' },
                [1,2,3,4].map(value => h('button', {
                  key:value, type:'button', className:`amc-stage-button${stage===value?' is-on':''}`,
                  onClick:()=>setStage(value),
                }, `阶段 ${value}`))),
            },
              !selectedChampionId ? h('div',{className:'amc-empty'},'先在“英雄与阵容”选择你的英雄，海克斯推荐才能按英雄适配度排序。') : null,
              selectedChampionId ? h('div',{className:'amc-pick-strip'},
                h('div',{className:'amc-pick-block'},
                  h('div',{className:'amc-pick-label-row'},
                    h('span',{className:'amc-pick-label'},`当前候选海克斯（支持 3 选 1 / 4 选 1，最多 ${MAX_OFFERED_AUGMENTS} 个）`),
                    h('div',{className:'amc-ocr-actions'},
                      h('button',{type:'button',className:`amc-ocr-button${ocrBusy?' is-busy':''}`,onClick:()=>recognizeAugments(),disabled:ocrBusy||ocrRestarting,title:'截取游戏窗口标题区域，用纯内存 Windows OCR 识别 3/4 张海克斯卡'},ocrBusy?'识别中…':'识别屏幕海克斯'),
                      h('button',{type:'button',className:`amc-ocr-restart-btn${ocrRestarting?' is-busy':''}`,'data-testid':'ocr-restart-button',onClick:restartOcrWorker,disabled:ocrBusy||ocrRestarting,title:'OCR 启动失败或卡死时，强制终止旧进程并重新拉起 Windows OCR 引擎'},ocrRestarting?'重启中…':'↻ 重启 OCR'))),
                  h('div',{className:'amc-chip-wrap'},offered.length
                    ? offered.map(id=>h('span',{key:id,className:'amc-pick-chip'},h('span',null,augmentById.get(id)?.name||`#${id}`),h('button',{type:'button','aria-label':'移除',onClick:()=>setOffered(current=>current.filter(x=>x!==id))},'×')))
                    : h('span',{className:'amc-muted amc-small'},'还没标记；点“识别屏幕海克斯”或开启上方局内悬浮窗自动识别刷新。'))))
              : null,
              augmentResult?.pickedAugmentIds?.length ? h('div',{className:'amc-dynamic-note'},`已根据 ${augmentResult.pickedAugmentIds.length} 个已选海克斯重排；联动仅对口径一致的全局双海克斯样本作保守参考，并非该英雄的完整联合胜率。`) : null,
              pendingTransmute ? h(TransmuteQuickResolver, {
                pending: pendingTransmute,
                catalog: augmentCatalog,
                picked,
                assetsBase,
                tierMap: guide?.augmentStatsMap || null,
                onResolve: resolveTransmute,
                onDismiss: dismissTransmute,
              }) : null,
              ocrMessage ? h('div',{className:`amc-ocr-note${ocrMessage.startsWith('识别失败')?' is-error':''}`},
                h('span', null, ocrMessage),
                ocrMessage.startsWith('识别失败') ? h('button', { type: 'button', className: 'amc-ocr-inline-retry', disabled: ocrBusy || ocrRestarting, onClick: restartOcrWorker }, '立即重启 OCR') : null) : null,
              augmentResult && !augmentResult.stageHasData ? h('div', { className: 'amc-empty amc-evidence-note' }, `该英雄的阶段 ${stage} 数据暂不可用；当前三选一仍会显示，但不会用其他阶段的胜率冒充。`) : null,
              offered.length > 0
                ? h(React.Fragment, null,
                  h('div', { className: 'amc-offered-compare-head' }, h('strong', null, `当前候选对比（${offered.length} 张）`)),
                  h('div', { className: 'amc-augment-list' }, recommendedAugments.map((row) => h(AugmentRow, {
                    key: row.id, row, compact: false, showRarityBadge: true,
                    offered: offered.includes(row.id), picked: picked.includes(row.id), selected: preview?.id === row.id,
                    onOffered: toggleOffered, onPicked: togglePicked, onBuild: (augment) => setPreviewAugmentId(augment.id),
                  }))),
                  hasRarityRows ? h('div', { className: 'amc-browse-divider' }, '本阶段按品质速览') : null,
                  renderRarityBrowser())
                : (hasRarityRows
                  ? renderRarityBrowser()
                  : (recommendedAugments.length
                    ? h('div', { className: 'amc-augment-list' }, recommendedAugments.map((row) => h(AugmentRow, {
                      key: row.id, row, compact: false, showRarityBadge: true,
                      offered: offered.includes(row.id), picked: picked.includes(row.id), selected: preview?.id === row.id,
                      onOffered: toggleOffered, onPicked: togglePicked, onBuild: (augment) => setPreviewAugmentId(augment.id),
                    })))
                    : selectedChampionId ? h('div',{className:'amc-empty'},busy || !augmentResult ? '正在计算当前分段推荐…' : '这个阶段暂时没有该英雄的可用样本；不会回退成全阶段胜率。') : null)),
              selectedChampionId && (hasRarityRows || recommendedAugments.length) ? augFootnote : null)),
          h('div',{className:'amc-column'},pickedPanel,currentBuildSection)));

      const currentRecommendedItems = selectedBuild?.recommendedItems
        ?? [];

      const buildTab = h('div', { className: 'amc-columns amc-columns-builds' },
        h('div', { className: 'amc-column amc-column-wide' },
          (picked.length > 0 || selectedBuild?.liveInventory) && selectedBuild
            ? h(Section, {
              title: selectedChampion ? `${selectedChampion.name} · 当前海克斯动态出装` : '当前海克斯动态出装',
              extra: h('div', { className: 'amc-section-extra' },
                h('span', { className: 'amc-pos-badge' }, buildTitle),
                typeof selectedBuild.winRate === 'number' ? h('span', { className: 'amc-win' }, `胜率 ${rate(selectedBuild.winRate)}`) : null,
                selectedBuild.sampleCount ? h('span', { className: 'amc-muted amc-small' }, `样本 ${compactNumber(selectedBuild.sampleCount)}`) : null),
            },
              h(SpecialAugmentBuildPanel, { advisories: selectedBuild.specialAugmentBuilds }),
              selectedBuild.liveInventory ? h('div', { className: 'amc-dynamic-note' },
                `局内实时进度：已成型 ${selectedBuild.liveInventory.completedBuildCount}/${selectedBuild.liveInventory.maxBuildSlots}`
                + (selectedBuild.liveInventory.ignoredTrinketsAndConsumables?.length ? ` · 已忽略饰品/消耗品 ${selectedBuild.liveInventory.ignoredTrinketsAndConsumables.length} 件` : '')
                + (selectedBuild.liveInventory.sellStarterHint ? ` · ${selectedBuild.liveInventory.sellStarterHint}` : '')) : null,
              selectedBuild.orderAdjustments?.length ? h('ul', { className: 'amc-reasons' },
                selectedBuild.orderAdjustments.map((msg, idx) => h('li', { key: idx, className: 'amc-synergy' }, msg))) : null,
              h(BuildOrderTable, { build: selectedBuild, liveInv: selectedBuild.liveInventory }),
              buildNote ? h('p', { className: 'amc-muted amc-small' }, buildNote) : null)
            : null,
          guide?.builds?.length
            ? guide.builds.map((arch, idx) => h(Section, {
              key: `${arch.key}-${idx}`,
              className: 'amc-archetype-card',
              title: `#${idx + 1} ${arch.keyLabel || arch.key || '推荐流派'}`,
              extra: h('div', { className: 'amc-archetype-badges' },
                typeof arch.winRate === 'number' ? h('span', { className: 'amc-win' }, `胜率 ${rate(arch.winRate)}`) : null,
                typeof (arch.archetypeShare ?? arch.pickRate) === 'number' ? h('span', { className: 'amc-count-pill' }, `占比 ${rate(arch.archetypeShare ?? arch.pickRate)}`) : null,
                h('span', { className: 'amc-muted amc-small' }, `样本 ${compactNumber(arch.archetypeSampleCount ?? arch.sampleCount)}`)),
            },
              !picked.length && idx === 0 && selectedBuild?.specialAugmentBuilds?.length
                ? h(SpecialAugmentBuildPanel, { advisories: selectedBuild.specialAugmentBuilds })
                : null,
              h(BuildOrderTable, { build: arch, liveInv: null })))
            : (!picked.length
              ? h(Section, { title: selectedChampion ? `${selectedChampion.name} · 推荐构筑` : '推荐构筑' },
                selectedBuild
                  ? h(BuildOrderTable, { build: selectedBuild, liveInv: selectedBuild.liveInventory })
                  : h('div', { className: 'amc-empty' }, buildEmpty))
              : null)),
        h('div', { className: 'amc-column' },
          h(Section, { title: '技能与召唤师技能' },
            guide?.skills?.length
              ? h('div', { className: 'amc-kv-list' }, guide.skills.map((skill) => h('div', { key: skill.order, className: 'amc-kv-row' },
                h('span', { className: 'amc-kv-label' }, skill.order),
                h('span', null, `胜率 ${rate(skill.winRate)} · 样本 ${compactNumber(skill.sampleCount)}`))))
              : h('div', { className: 'amc-empty' }, '暂无数据。'),
            guide?.summoners?.length
              ? h('div', { className: 'amc-kv-list' }, guide.summoners.map((row, index) => h('div', { key: index, className: 'amc-kv-row' },
                h('span', { className: 'amc-kv-label' }, `技能组合 ${index + 1}`),
                h('span', null, `${(row.spellNames || row.spells || []).join(' + ')} · 胜率 ${rate(row.winRate)}`))))
              : null),
          h(Section, {
            title: '当前最推荐',
            className: 'amc-rec-items-section',
            extra: h('span', {className:'amc-muted amc-small'}, '按购买顺序 · 右侧为英雄整体数据'),
          },
            picked.length > 0 && selectedBuild ? h('div', {className:'amc-manual-help'},
              selectedBuild.augmentSpecific
                ? '参考「' + selectedBuild.primaryDriverAugmentName + '」的单海克斯路线，其他已选效果单独核对。'
                : '以英雄常规路线为基础，结合已选海克斯核对装备。') : null,
            currentRecommendedItems.length
              ? h('div', { className: 'amc-item-list', 'data-testid': 'current-recommended-items' },
                currentRecommendedItems.map((item, idx) => h('div', {
                  key: item.id,
                  className: `amc-rec-item-row is-${item.badgeTone || 'normal'}`,
                  'data-item-id': item.id,
                },
                  h('div', { className: 'amc-rec-item-top' },
                    h('span', { className: 'amc-rec-item-rank' }, `#${idx + 1}`),
                    h(Avatar, { src: item.icon, alt: item.name, small: true }),
                    h('span', { className: 'amc-rec-item-name', title: item.name }, item.name),
                    item.badge ? h('span', { className: `amc-rec-badge is-${item.badgeTone || 'normal'}` }, item.badge) : null,
                    h('span', { className: 'amc-rec-item-stats amc-muted',
                      title: item.sampleCount ? '该英雄整体样本 ' + item.sampleCount + ' 局，含各类海克斯' : '' },
                      typeof item.winRate === 'number'
                        ? `胜率 ${rate(item.winRate)}${typeof item.pickRate === 'number' ? ` · 选取 ${rate(item.pickRate)}` : ''}`
                        : (item.sampleCount ? `样本 ${compactNumber(item.sampleCount)}` : ''))),
                  item.reason ? h('div', { className: 'amc-rec-item-reason' }, item.reason) : null)))
              : h('div', { className: 'amc-empty' }, selectedBuild?.liveInventory?.remainingSlots === 0 ? '已满装，无需继续购买。' : '暂无数据。'))));

      const viewMeta = tab === 'champions'
        ? { title: '英雄与阵容', icon: 'M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z' }
        : tab === 'augments'
          ? { title: '海克斯推荐', icon: 'M12 2.8L20 7v10l-8 4.2L4 17V7l8-4.2z' }
          : { title: '出装与流派', icon: 'M14.5 17.5L3 6V3h3l11.5 11.5M13 19l6-6M16 16l4 4' };

      const hasWco = Boolean(wcoActive || (typeof navigator !== 'undefined' && navigator.windowControlsOverlay?.visible));
      const topbar = h('header', { className: `amc-topbar${hasWco ? ' has-wco' : ''}`, 'data-testid': 'app-topbar' },
        h('div', { className: 'amc-topbar-left' },
          h('span', { className: 'amc-topbar-view' },
            h(SvgIcon, { pathD: viewMeta.icon, size: 14, strokeWidth: 2 }),
            h('strong', null, viewMeta.title)),
          h('span', { className: 'amc-topbar-sep', 'aria-hidden': true }, '/'),
          selectedChampion
            ? h('div', { className: 'amc-topbar-hero' },
              h(Avatar, { src: asset(assetsBase, selectedChampion.icon), alt: selectedChampion.name, className: 'amc-avatar-xs' }),
              h('span', { className: 'amc-topbar-hero-name' }, selectedChampion.name),
              selectedChampion.title ? h('span', { className: 'amc-topbar-hero-alias' }, selectedChampion.title) : null,
              h('span', { className: 'amc-topbar-chip' }, dataset === 'high' ? '高分段' : '全分段'),
              picked.length > 0 ? h('span', { className: 'amc-topbar-chip is-brand' }, `已选 ${picked.length} 海克斯`) : null)
            : h('span', { className: 'amc-topbar-sub' }, '海克斯大乱斗 · 多源数据与局内悬浮助手')),
        h('div', { className: 'amc-topbar-actions' },
          !isAdmin ? h('button', {
            type: 'button',
            className: 'amc-top-btn is-warn',
            'data-testid': 'topbar-admin-btn',
            disabled: elevating,
            title: 'WeGame / 英雄联盟以管理员权限运行；未提权时 Windows 会拦截局内鼠标自动识别与卡顶点击。点击以管理员身份重启海斗教练。',
            onClick: relaunchAsAdmin,
          },
          h(SvgIcon, { pathD: 'M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z', size: 13, strokeWidth: 2 }),
          h('span', null, elevating ? '正在提权…' : '提权适配局内点击')) : null,
          h('button', {
            type: 'button',
            className: `amc-top-btn${alwaysOnTop ? ' is-on' : ''}`,
            'data-testid': 'topbar-pin-btn',
            title: alwaysOnTop ? '取消窗口置顶' : '窗口置顶（选人切屏更方便）',
            onClick: toggleWindowPin,
          },
          h(SvgIcon, { pathD: 'M12 17v5M9 10.76a2 2 0 01-1.11 1.79l-1.78.9A2 2 0 005 15.24V16h14v-.76a2 2 0 00-1.11-1.79l-1.78-.9A2 2 0 0115 10.76V6a1 1 0 011-1h.5V3h-9v2H8a1 1 0 011 1v4.76z', size: 13, strokeWidth: 1.9 }),
          h('span', null, alwaysOnTop ? '已置顶' : '置顶')),
          h('button', {
            type: 'button',
            className: 'amc-top-btn amc-top-icon-btn',
            title: '重新加载界面 (Ctrl+R)',
            'aria-label': '重新加载界面',
            onClick: triggerWindowReload,
          }, h(SvgIcon, { pathD: 'M21 12a9 9 0 11-2.64-6.36M21 4v5h-5', size: 13, strokeWidth: 2 })),
          h('button', {
            type: 'button',
            className: 'amc-top-btn amc-top-ver',
            'data-testid': 'topbar-about-btn',
            title: '版本信息、缩放与快捷键',
            onClick: () => setAboutOpen(true),
          },
          h(SvgIcon, { pathD: 'M12 16v-4M12 8h.01M22 12a10 10 0 11-20 0 10 10 0 0120 0z', size: 13, strokeWidth: 1.9 }),
          h('span', null, `v${APP_VERSION}`))));

      const aboutModal = aboutOpen ? h('div', {
        className: 'amc-modal-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '关于海斗教练',
        onClick: (e) => { if (e.target === e.currentTarget) setAboutOpen(false); },
      },
      h('div', { className: 'amc-modal-card' },
        h('div', { className: 'amc-modal-head' },
          h('div', { className: 'amc-modal-brand' },
            h('span', { className: 'amc-brand-mark amc-brand-mark-sm', 'aria-hidden': true }, brandCrest),
            h('div', null,
              h('strong', null, `海斗教练 v${APP_VERSION}`),
              h('div', { className: 'amc-muted amc-small' }, `数据快照 ARAMKit ${version ? `v${version}` : ''} · AramHex · OP.GG`))),
          h('button', { type: 'button', className: 'amc-modal-close', 'aria-label': '关闭', onClick: () => setAboutOpen(false) }, '✕')),
        h('p', { className: 'amc-modal-desc' }, '独立运行的英雄联盟海克斯大乱斗选人、海克斯评估与动态出装助手。支持 173 英雄本地秒开 + 后台多源校准、WeGame 免提权客户端识别、棱彩/黄金/白银三阶海克斯视图、双屏 OCR 与局内点选自动确认、敌方魔抗法穿提醒与多海克斯驱动动态出装。'),
        h('div', { className: 'amc-modal-row' },
          h('span', { className: 'amc-muted amc-small' }, '界面缩放'),
          h('div', { className: 'amc-modal-zoom-btns' },
            h('button', { type: 'button', className: 'amc-mini-button', onClick: () => triggerWindowZoom('out') }, '缩小 -'),
            h('button', { type: 'button', className: 'amc-mini-button', onClick: () => triggerWindowZoom('reset') }, '100%'),
            h('button', { type: 'button', className: 'amc-mini-button', onClick: () => triggerWindowZoom('in') }, '放大 +'))),
        h('div', { className: 'amc-modal-foot' }, '快捷键：Ctrl+R 刷新 · Ctrl +/-/0 缩放 · 非 Riot Games 官方应用。'))) : null;

      return h('div', { className: 'amc-root amc-app-shell' },
        sidebar,
        h('div', { className: 'amc-main-col' },
          topbar,
          h('main', { className: 'amc-workspace', ref: scrollRoot },
            autoResetMessage ? h('div', { className: 'amc-dynamic-note', role: 'status', 'data-testid': 'auto-reset-banner' }, autoResetMessage) : null,
            error ? h('div', { className: 'amc-error' }, error) : null,
            tab === 'champions' ? championTab : tab === 'augments' ? augmentTab : buildTab,
            h('footer', { className: 'amc-bottom-tools', 'aria-label': '辅助设置与数据来源' },
              h('div', { className: 'amc-status-bar amc-overlay-bar', 'data-testid': 'overlay-controls' },
                h('label', { className: 'amc-toggle-inline' },
                  h('input', { type: 'checkbox', checked: overlayEnabled, onChange: (e) => toggleOverlay(e.target.checked) }),
                  h('strong', null, '局内侧边悬浮窗（仅局内显示）')),
                h('label', { className: 'amc-toggle-inline' },
                  h('input', { type: 'checkbox', checked: autoRefreshEnabled, onChange: (e) => setAutoRefreshEnabled(e.target.checked) }),
                  h('span', null, '自动识别海克斯与刷新（Reroll）')),
                h('button', {
                  type: 'button',
                  className: 'amc-scan-button',
                  onClick: () => setEdgeSide((s) => (s === 'left' ? 'right' : 'left')),
                }, `贴边：${edgeSide === 'left' ? '左侧' : '右侧'}`),
                h('button', {
                  type: 'button',
                  className: 'amc-scan-button',
                  onClick: previewOverlay,
                }, '桌面预览 4 卡悬浮框'),
                overlayMessage ? h('span', { className: 'amc-muted amc-small' }, overlayMessage) : null),
              h(ChatTransmuteMonitor, { key: resetKey, championId: selectedChampionId, picked, catalog: augmentCatalog, onReplace: manuallyPick, request: api, ready: pickedLoadedFor === selectedChampionId }),
              h('details', { className: 'amc-source-info' },
                h('summary', null, `数据来源与离线表单：ARAMKit + AramHex + OP.GG · ${dataset === 'high' ? '高分段模式' : '全分段模式'}${offlineStatus?.available ? ` · 本地离线 v${offlineStatus.version}（${(offlineStatus.sizeBytes / 1024 / 1024).toFixed(2)} MB）` : ''}`),
                h('p', null, '点击英雄时会立即从本地全 173 英雄离线表单秒出推荐，随后在后台静默联网拉取最新多源数据（ARAMKit + AramHex + OP.GG）校准；断网或源站不可达时自动使用本地离线表单保底。'),
                h('div', { className: 'amc-offline-actions' },
                  h('button', { type: 'button', className: 'amc-scan-button', disabled: offlineUpdating, onClick: refreshOfflineSnapshot }, offlineUpdating ? '正在更新离线表单…' : '⟳ 更新全英雄离线表单'),
                  offlineMessage ? h('span', { className: 'amc-muted amc-small' }, offlineMessage) : null),
                sourceReceipt ? h('p', { style: { overflowWrap: 'anywhere' } }, `主源 ARAMKit 快照：${sourceReceipt.dataPath}；日期 ${sourceReceipt.dataDate}；统计对局 ${compactNumber(sourceReceipt.sampleCount)}。`) : null,
                currentRecommendation?.multiSource?.sources ? h('ul', { className: 'amc-note-list' },
                  currentRecommendation.multiSource.sources.map((src) => h('li', { key: src.id }, `${src.name}（${src.available ? '已融合' : '未加载'}）：${src.scope}`))) : null,
                h('p', null, '特殊机制海克斯（法转物 / 物转法 / 迷人蝴蝶等）会单独列出适配装备，不打乱英雄原本六神装排序。')))),
          aboutModal));
    }

    function PanelIcon() {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 18,
        height: 18,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        'aria-hidden': true,
      },
        h('path', { d: 'M12 2.8 20 7v10l-8 4.2L4 17V7l8-4.2Z' }),
        h('path', { d: 'M8 9.2h8M8 12.2h8M8 15.2h5' }));
    }

    const CSS = `
      .amc-root {
        box-sizing: border-box;
        height: 100%;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        padding: 16px clamp(16px, 2.8vw, 34px) 56px;
        color: var(--coach-label-primary);
        background: var(--coach-bg-base);
        font-family: inherit;
        font-size: 13.5px;
        line-height: 1.5;
      }
      .amc-root * { box-sizing: border-box; }
      .amc-source-info {
        margin: 0 0 8px; padding: 6px 12px; font-size: 11.5px;
        border: 1px solid var(--coach-border-l1); border-radius: 10px;
        background: var(--coach-bg-layer-1); color: var(--coach-label-secondary);
        box-shadow: var(--coach-shadow-soft);
      }
      .amc-source-info summary { cursor: pointer; font-weight: 500; }
      .amc-source-info p { margin: 5px 0; }
      .amc-preview-build { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--coach-border-l1); }
      .amc-header {
        display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
        margin-bottom: 10px; padding: 11px 16px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1);
        border-radius: 14px; box-shadow: var(--coach-shadow-card);
      }
      .amc-brand { display: flex; align-items: center; gap: 13px; }
      .amc-brand-mark {
        width: 42px; height: 42px; border-radius: 13px;
        display: grid; place-items: center;
        background: var(--coach-brand-gradient);
        color: #ffffff;
        font-size: 19px; font-weight: 800;
        box-shadow: 0 6px 14px rgba(79, 70, 229, 0.25);
      }
      .amc-brand h1 { margin: 0; font-size: 20px; font-weight: 750; line-height: 1.2; letter-spacing: -.01em; }
      .amc-brand p { margin: 2px 0 0; color: var(--coach-label-secondary); font-size: 12px; }
      .amc-header-meta { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
      .amc-version { color: var(--coach-label-tertiary); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .amc-segment {
        display: inline-flex; padding: 3px; gap: 2px;
        background: var(--coach-bg-layer-2); border: 1px solid var(--coach-border-l1);
        border-radius: 10px;
      }
      .amc-segment-button, .amc-stage-button {
        appearance: none; border: 0; background: transparent; color: var(--coach-label-secondary);
        padding: 4px 10px; font: inherit; font-size: 12px; cursor: pointer; border-radius: 7px;
        transition: color .15s ease, box-shadow .15s ease;
      }
      .amc-segment-button.is-on, .amc-stage-button.is-on {
        background: var(--coach-bg-layer-1); color: var(--coach-label-primary); font-weight: 650;
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
      }
      .amc-theme-switch {
        display: inline-flex; align-items: center; gap: 2px; padding: 3px;
        background: var(--coach-bg-layer-2); border: 1px solid var(--coach-border-l1); border-radius: 10px;
      }
      .amc-theme-btn {
        appearance: none; border: 0; background: transparent; color: var(--coach-label-secondary);
        width: 26px; height: 24px; border-radius: 7px; display: grid; place-items: center; cursor: pointer;
        transition: background .15s ease, color .15s ease;
      }
      .amc-theme-btn:hover { color: var(--coach-label-primary); }
      .amc-theme-btn.is-on {
        background: var(--coach-bg-layer-1); color: var(--coach-brand-primary);
        box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
      }
      .amc-status-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        border: 1px solid var(--coach-border-l1); border-radius: 11px;
        background: var(--coach-bg-layer-1); padding: 7px 13px;
        color: var(--coach-label-secondary); font-size: 12px; margin-bottom: 8px;
        box-shadow: var(--coach-shadow-soft);
      }
      .amc-status-copy { color: var(--coach-label-secondary); }
      .amc-status-detail { color: var(--coach-label-secondary); opacity: .9; }
      .amc-scan-button {
        appearance: none; border: 1px solid var(--coach-border-l2); border-radius: 999px;
        background: var(--coach-bg-layer-1); color: var(--coach-label-primary);
        padding: 5px 12px; font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; flex: none;
        transition: border-color .15s ease, color .15s ease;
      }
      .amc-scan-button:hover:not(:disabled) { border-color: var(--coach-brand-primary); color: var(--coach-brand-primary); background: var(--coach-brand-soft); }
      .amc-scan-button.is-busy { opacity: .65; cursor: progress; }
      .amc-live-pill {
        display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
        border-radius: 999px; border: 1px solid var(--coach-border-l1);
        background: var(--coach-bg-layer-2); color: var(--coach-label-primary);
        font-size: 12px; font-weight: 500; white-space: nowrap;
      }
      .amc-live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--coach-state-idle-primary); }
      .amc-live-champ-select .amc-live-dot, .amc-live-lobby .amc-live-dot { background: var(--coach-state-success-primary); box-shadow: 0 0 0 3px var(--coach-state-success-soft); }
      .amc-live-in-game .amc-live-dot { background: var(--coach-brand-primary); box-shadow: 0 0 0 3px var(--coach-brand-soft); }
      .amc-live-offline .amc-live-dot { background: var(--coach-state-warn-primary); }
      .amc-tabs {
        display: inline-flex; gap: 4px; padding: 3px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1);
        border-radius: 11px; margin-bottom: 10px; box-shadow: var(--coach-shadow-soft);
      }
      .amc-tab {
        appearance: none; border: 0; background: transparent; color: var(--coach-label-secondary);
        padding: 6px 15px; font: inherit; font-size: 12.5px; font-weight: 550; cursor: pointer;
        border-radius: 8px; transition: color .15s ease;
      }
      .amc-tab:hover { color: var(--coach-label-primary); }
      .amc-tab.is-on { background: var(--coach-brand-soft); color: var(--coach-brand-primary); font-weight: 650; }
      .amc-columns { display: grid; grid-template-columns: minmax(290px, 0.85fr) minmax(0, 1.8fr); gap: 14px; align-items: start; }
      .amc-columns-champs { grid-template-columns: minmax(256px, 286px) minmax(0, 1fr); }
      .amc-columns-builds { grid-template-columns: minmax(0, 1.35fr) minmax(300px, 0.95fr); }
      .amc-column { min-width: 0; display: flex; flex-direction: column; gap: 12px; }
      .amc-augment-layout { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(300px, .9fr); gap: 14px; align-items: start; }
      .amc-ranking-explanation { margin-top: 14px; }
      .amc-ranking-explanation summary { cursor: pointer; color: var(--coach-label-secondary); font-size: 12px; }
      .amc-reset-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; margin: -2px 0 11px; }
      .amc-reset-button {
        appearance: none; border: 1px solid rgba(217, 119, 6, 0.35); background: var(--coach-state-warn-soft);
        color: var(--coach-state-warn-primary); border-radius: 10px; padding: 6px 13px;
        font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; transition: border-color .15s ease;
      }
      .amc-reset-button:hover { border-color: var(--coach-state-warn-primary); filter: brightness(.97); }
      .amc-section {
        border: 1px solid var(--coach-border-l1); border-radius: 16px;
        background: var(--coach-bg-layer-1); padding: 18px; min-width: 0;
        box-shadow: var(--coach-shadow-card);
      }
      .amc-section-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 13px; flex-wrap: wrap; }
      .amc-section-head h2 { margin: 0; font-size: 14.5px; font-weight: 700; letter-spacing: -.005em; }
      .amc-section-extra { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .amc-pos-badge {
        display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
        background: var(--coach-brand-soft); color: var(--coach-brand-primary);
        font-size: 11.5px; font-weight: 650;
      }
      .amc-count-pill {
        display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px;
        background: var(--coach-bg-layer-2); color: var(--coach-label-primary);
        font-size: 11.5px; font-weight: 600; border: 1px solid var(--coach-border-l1);
      }
      .amc-search input {
        width: 100%; height: 36px; border-radius: 10px; border: 1px solid var(--coach-border-l1);
        background: var(--coach-bg-base); color: var(--coach-label-primary); padding: 0 12px;
        font: inherit; font-size: 13px; margin-bottom: 10px; transition: border-color .15s ease;
      }
      .amc-search input:focus { border-color: var(--coach-brand-primary); background: var(--coach-bg-layer-1); }
      .amc-section-compact { padding: 12px 10px; }
      .amc-section-compact .amc-section-head { margin-bottom: 8px; padding: 0 2px; }
      .amc-section-compact .amc-search input { height: 32px; font-size: 12.5px; margin-bottom: 8px; }
      .amc-list { display: flex; flex-direction: column; gap: 3px; max-height: calc(100vh - 190px); min-height: 460px; overflow: auto; padding-right: 2px; }
      .amc-champ-row { display: flex; align-items: center; gap: 4px; border-radius: 9px; border: 1.5px solid transparent; padding-right: 5px; transition: box-shadow .12s ease, background-color .12s ease; }
      .amc-champ-row:hover, .amc-champ-row.is-selected { background: var(--coach-bg-layer-2); }
      .amc-champ-row.is-selected { border-color: var(--coach-brand-primary); }
      .amc-champ-row.is-teammate {
        background: var(--coach-state-success-soft);
        border-color: var(--coach-state-success-primary);
      }
      .amc-champ-row.is-teammate:hover {
        border-color: var(--coach-state-success-primary);
      }
      .amc-champ-row.is-teammate.is-selected {
        background: var(--coach-bg-layer-2);
        border-color: var(--coach-state-success-primary);
        box-shadow: inset 0 0 0 1px var(--coach-brand-primary);
      }
      .amc-champ-main { appearance: none; border: 0; background: transparent; color: inherit; text-align: left; display: flex; align-items: center; gap: 8px; padding: 5px 6px; border-radius: 8px; flex: 1; min-width: 0; cursor: pointer; font: inherit; }
      .amc-avatar-row { width: 28px; height: 28px; border-radius: 7px; }
      .amc-champ-copy { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1px; }
      .amc-champ-name-line { display: flex; align-items: baseline; gap: 5px; min-width: 0; white-space: nowrap; overflow: hidden; line-height: 1.3; }
      .amc-champ-name-line strong { font-size: 12.5px; font-weight: 650; flex: 0 0 auto; white-space: nowrap; }
      .amc-champ-alias { font-size: 11px; color: var(--coach-label-secondary); flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-champ-meta { display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; white-space: nowrap; overflow: hidden; font-size: 11px; line-height: 1.25; font-variant-numeric: tabular-nums; }
      .amc-champ-meta .amc-tier { min-width: 17px; height: 15px; padding: 0 4px; font-size: 10px; border-radius: 4px; }
      .amc-meta-dot { color: var(--coach-label-tertiary, var(--coach-border-l2)); opacity: .75; }
      .amc-champ-row-btns { display: flex; align-items: center; gap: 3px; flex: none; }
      .amc-pill-micro {
        appearance: none; border: 1px dashed var(--coach-border-l2); background: transparent;
        color: var(--coach-label-secondary); border-radius: 6px; padding: 2px 5px;
        font: inherit; font-size: 10.5px; font-weight: 500; line-height: 1.25; cursor: pointer; white-space: nowrap;
      }
      .amc-pill-micro:hover:not(:disabled) { border-style: solid; border-color: var(--coach-state-success-primary); color: var(--coach-state-success-primary); background: var(--coach-state-success-soft); }
      .amc-pill-micro.is-team { border-style: solid; border-color: var(--coach-state-success-primary); color: var(--coach-state-success-primary); background: var(--coach-state-success-soft); font-weight: 600; }
      .amc-pill-micro:disabled { opacity: .4; cursor: default; }
      .amc-pill-queue { border-style: solid; border-color: transparent; background: var(--coach-brand-soft); color: var(--coach-brand-primary); font-weight: 600; }
      .amc-pill-queue:hover:not(:disabled) { border-color: var(--coach-brand-primary); background: var(--coach-brand-soft); color: var(--coach-brand-primary); }
      .amc-avatar { width: 34px; height: 34px; border-radius: 9px; object-fit: cover; flex: none; display: block; }
      .amc-avatar-sm { width: 22px; height: 22px; border-radius: 6px; }
      .amc-avatar-fallback { display: grid; place-items: center; background: var(--coach-bg-layer-2); color: var(--coach-label-secondary); font-size: 13px; font-weight: 600; }
      .amc-tier { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 18px; padding: 0 5px; border-radius: 6px; font-size: 10.5px; font-weight: 700; color: var(--coach-label-primary); background: var(--coach-bg-layer-2); }
      .amc-tier-s { color: var(--coach-state-success-primary); background: var(--coach-state-success-soft); }
      .amc-tier-a { color: var(--coach-brand-primary); background: var(--coach-brand-soft); }
      .amc-tier-d { color: var(--coach-state-error-primary); background: var(--coach-state-error-soft); }
      .amc-win { color: var(--coach-state-success-primary); font-weight: 700; font-variant-numeric: tabular-nums; }
      .amc-win-lg { font-size: 16px; }
      .amc-muted { color: var(--coach-label-secondary); }
      .amc-small { font-size: 11.5px; }
      .amc-text-button { appearance: none; border: 0; background: transparent; color: var(--coach-brand-primary); font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; padding: 3px 5px; border-radius: 6px; white-space: nowrap; }
      .amc-text-button:hover:not(:disabled) { background: var(--coach-brand-soft); }
      .amc-hero-overview-grid { display: grid; grid-template-columns: minmax(225px, 0.85fr) minmax(0, 1.55fr); gap: 16px; align-items: stretch; }
      .amc-hero-left { display: flex; flex-direction: column; justify-content: space-between; gap: 12px; min-width: 0; }
      .amc-champion-summary { display: flex; align-items: flex-start; gap: 12px; }
      .amc-champion-summary .amc-avatar { width: 54px; height: 54px; border-radius: 14px; box-shadow: var(--coach-shadow-soft); }
      .amc-hero-name-lg { font-size: 16px; font-weight: 750; }
      .amc-name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .amc-champion-summary p { margin: 3px 0 0; font-size: 12px; }
      .amc-action-row { display: flex; gap: 8px; flex-wrap: wrap; }
      .amc-button {
        appearance: none; border: 0; background: var(--coach-brand-gradient); color: #ffffff;
        border-radius: 10px; padding: 8px 14px; font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
        box-shadow: 0 3px 10px rgba(79, 70, 229, 0.24); transition: transform .1s ease, filter .15s ease;
      }
      .amc-button:hover { filter: brightness(1.06); }
      .amc-button:active { transform: translateY(1px); }
      .amc-button-ghost {
        background: var(--coach-bg-layer-1); color: var(--coach-label-primary);
        border: 1px solid var(--coach-border-l2); box-shadow: none;
      }
      .amc-button-ghost:hover { border-color: var(--coach-brand-primary); color: var(--coach-brand-primary); background: var(--coach-brand-soft); filter: none; }
      .amc-hero-loadout-box {
        border: 1px solid var(--coach-border-l1); border-radius: 13px;
        background: var(--coach-bg-base); padding: 12px 14px;
        display: flex; flex-direction: column; gap: 11px; min-width: 0;
      }
      .amc-hero-loadout-empty { justify-content: center; align-items: center; text-align: center; min-height: 110px; }
      .amc-loadout-top-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      .amc-loadout-cell { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .amc-loadout-label { font-size: 11px; font-weight: 700; color: var(--coach-label-secondary); letter-spacing: .02em; }
      .amc-loadout-meta { font-size: 11px; color: var(--coach-label-secondary); font-variant-numeric: tabular-nums; }
      .amc-loadout-alt { font-size: 10.5px; color: var(--coach-label-tertiary); }
      .amc-spell-row, .amc-skill-block { display: flex; flex-direction: column; gap: 3px; }
      .amc-spell-icons { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .amc-spell-pill {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 3px 8px 3px 3px; border-radius: 8px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1);
        font-size: 12px; font-weight: 600; color: var(--coach-label-primary);
      }
      .amc-spell-img { width: 22px; height: 22px; border-radius: 6px; object-fit: cover; display: block; }
      .amc-skill-keys { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .amc-keycap {
        display: inline-flex; align-items: center; justify-content: center;
        padding: 2px 7px; border-radius: 6px; font-size: 11.5px; font-weight: 700;
        border: 1px solid var(--coach-border-l1);
      }
      .amc-keycap.is-primary { background: var(--coach-brand-soft); color: var(--coach-brand-primary); border-color: rgba(79, 70, 229, 0.3); }
      .amc-keycap.is-secondary { background: var(--coach-state-success-soft); color: var(--coach-state-success-primary); border-color: rgba(5, 150, 105, 0.25); }
      .amc-keycap.is-tertiary { background: var(--coach-bg-layer-1); color: var(--coach-label-secondary); }
      .amc-skill-r { font-size: 10.5px; color: var(--coach-state-warn-primary); font-weight: 600; }
      .amc-loadout-build-row { padding-top: 9px; border-top: 1px solid var(--coach-border-l1); display: flex; flex-direction: column; gap: 6px; }
      .amc-loadout-build-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
      .amc-six-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
      .amc-six-slot {
        display: flex; align-items: center; gap: 6px; min-width: 0;
        padding: 5px 8px 5px 5px; border-radius: 8px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1);
      }
      .amc-six-name { font-size: 11.5px; font-weight: 500; color: var(--coach-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .amc-stat-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
      .amc-stat {
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-layer-1);
        border-radius: 13px; padding: 12px 13px; display: flex; flex-direction: column; gap: 6px; min-width: 0;
        box-shadow: var(--coach-shadow-soft);
      }
      .amc-stat-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .amc-stat-label { color: var(--coach-label-secondary); font-size: 12px; font-weight: 500; }
      .amc-stat-badge { width: 28px; height: 28px; border-radius: 9px; display: grid; place-items: center; flex: none; }
      .amc-stat-badge.is-rose { background: var(--coach-state-rose-soft); color: var(--coach-state-rose-primary); }
      .amc-stat-badge.is-indigo { background: var(--coach-brand-soft); color: var(--coach-brand-primary); }
      .amc-stat-badge.is-amber { background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary); }
      .amc-stat-badge.is-sky { background: var(--coach-state-sky-soft); color: var(--coach-state-sky-primary); }
      .amc-stat-badge.is-mint { background: var(--coach-state-success-soft); color: var(--coach-state-success-primary); }
      .amc-stat-value { font-size: 24px; font-weight: 800; line-height: 1.1; font-variant-numeric: tabular-nums; }
      .amc-stat-hint { color: var(--coach-label-tertiary); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-fill-bar { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 12px; padding: 9px 11px; border-radius: 10px; background: var(--coach-bg-base); border: 1px solid var(--coach-border-l1); }
      .amc-fill-title { font-size: 12px; font-weight: 650; color: var(--coach-label-primary); }
      .amc-fill-tag { font-size: 11.5px; font-weight: 650; padding: 2px 9px; border-radius: 999px; border: 1px solid transparent; }
      .amc-fill-tag.is-warn { background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary); border-color: rgba(217, 119, 6, 0.25); }
      .amc-fill-tag.is-indigo { background: var(--coach-brand-soft); color: var(--coach-brand-primary); border-color: rgba(79, 70, 229, 0.25); }
      .amc-fill-tag.is-rose { background: var(--coach-state-rose-soft); color: var(--coach-state-rose-primary); border-color: rgba(225, 29, 72, 0.25); }
      .amc-fill-tag.is-mint { background: var(--coach-state-success-soft); color: var(--coach-state-success-primary); border-color: rgba(5, 150, 105, 0.25); }
      .amc-fill-tag.is-sky { background: var(--coach-state-sky-soft); color: var(--coach-state-sky-primary); border-color: rgba(2, 132, 199, 0.25); }
      .amc-fill-tag.is-muted { background: var(--coach-bg-layer-2); color: var(--coach-label-secondary); border-color: var(--coach-border-l1); }
      .amc-note-list { margin: 10px 0 0; padding-left: 18px; color: var(--coach-label-secondary); font-size: 12.5px; }
      .amc-note-list li { margin: 3px 0; }
      .amc-team-wrap { margin-top: 12px; }
      .amc-team-empty { margin-top: 10px; }
      .amc-team-chip {
        display: inline-flex; flex-direction: column; gap: 3px;
        padding: 7px 10px; border: 1px solid var(--coach-border-l1);
        border-radius: 10px; font-size: 11.5px; background: var(--coach-bg-base);
      }
      .amc-team-chip-head { display: flex; align-items: center; gap: 6px; }
      .amc-team-chip-meta { color: var(--coach-label-secondary); font-size: 11px; }
      .amc-recommend-list { display: flex; flex-direction: column; gap: 8px; }
      .amc-recommend-card {
        appearance: none; border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        color: inherit; border-radius: 12px; padding: 10px 12px; display: flex; align-items: center;
        gap: 10px; text-align: left; font: inherit; cursor: pointer; transition: border-color .14s ease, box-shadow .14s ease;
      }
      .amc-recommend-card:hover, .amc-recommend-card.is-selected { border-color: var(--coach-brand-primary); background: var(--coach-brand-soft); }
      .amc-rank { color: var(--coach-label-tertiary); font-size: 11.5px; font-weight: 700; width: 24px; flex: none; }
      .amc-recommend-copy { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .amc-reason-line { color: var(--coach-brand-primary); font-size: 11.5px; font-weight: 500; }
      .amc-augment-list { display: flex; flex-direction: column; gap: 8px; }
      .amc-aug-row {
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        border-radius: 12px; padding: 11px 12px; display: flex; align-items: flex-start;
        justify-content: space-between; gap: 12px; transition: border-color .14s ease;
      }
      .amc-aug-row:hover { border-color: var(--coach-border-l2); }
      .amc-aug-row.is-selected { border-color: var(--coach-brand-primary); box-shadow: 0 0 0 1px var(--coach-brand-primary); }
      .amc-aug-row.is-compact {
        flex-direction: column; align-items: stretch; justify-content: flex-start;
        gap: 4px; padding: 8px 9px; border-radius: 10px; background: var(--coach-bg-layer-1);
      }
      .amc-aug-compact-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .amc-aug-compact-name {
        font-size: 12.5px; font-weight: 650; color: var(--coach-label-primary);
        flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .amc-aug-compact-score { font-size: 12.5px; flex: 0 0 auto; white-space: nowrap; }
      .amc-aug-compact-stats {
        display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; white-space: nowrap;
        overflow: hidden; font-size: 11px; color: var(--coach-label-secondary); font-variant-numeric: tabular-nums;
      }
      .amc-aug-ext-line {
        display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
        font-size: 11px; color: var(--coach-label-tertiary, var(--coach-label-secondary)); font-variant-numeric: tabular-nums;
      }
      .amc-rarity-browser { display: flex; flex-direction: column; gap: 10px; }
      .amc-rarity-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .amc-rarity-tab {
        appearance: none; display: inline-flex; align-items: center; gap: 6px;
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        color: var(--coach-label-secondary); border-radius: 999px; padding: 5px 12px;
        font: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
        transition: border-color .14s ease, color .14s ease;
      }
      .amc-rarity-tab:hover { border-color: var(--coach-border-l2); color: var(--coach-label-primary); }
      .amc-rarity-tab.is-on { border-color: var(--coach-brand-primary); background: var(--coach-brand-soft); color: var(--coach-brand-primary); }
      .amc-rarity-tab.is-gold.is-on { border-color: rgba(217, 119, 6, 0.55); background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary); }
      .amc-rarity-tab.is-silver.is-on { border-color: rgba(100, 116, 139, 0.55); background: var(--coach-bg-layer-2); color: var(--coach-label-primary); }
      .amc-rarity-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; background: var(--coach-label-tertiary); }
      .amc-rarity-dot.is-prismatic { background: linear-gradient(135deg, #6366f1, #a855f7, #ec4899); }
      .amc-rarity-dot.is-gold { background: #d97706; }
      .amc-rarity-dot.is-silver { background: #94a3b8; }
      .amc-rarity-columns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; align-items: start; }
      .amc-rarity-col, .amc-rarity-focus-box {
        border: 1px solid var(--coach-border-l1); border-radius: 13px;
        background: var(--coach-bg-base); padding: 9px; display: flex; flex-direction: column; gap: 7px; min-width: 0;
      }
      .amc-rarity-col.is-prismatic, .amc-rarity-focus-box.is-prismatic { border-top: 2.5px solid #7c3aed; }
      .amc-rarity-col.is-gold, .amc-rarity-focus-box.is-gold { border-top: 2.5px solid #d97706; }
      .amc-rarity-col.is-silver, .amc-rarity-focus-box.is-silver { border-top: 2.5px solid #94a3b8; }
      .amc-rarity-col-head {
        appearance: none; border: 0; background: transparent; color: var(--coach-label-primary);
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        width: 100%; padding: 3px 4px 5px; border-radius: 8px; cursor: pointer; font: inherit;
        border-bottom: 1px solid var(--coach-border-l1);
      }
      .amc-rarity-col-head:hover { background: var(--coach-bg-layer-2); }
      .amc-rarity-head-left { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; }
      .amc-rarity-head-action { font-size: 11px; color: var(--coach-brand-primary); font-weight: 600; white-space: nowrap; }
      .amc-rarity-col-list { display: flex; flex-direction: column; gap: 6px; }
      .amc-rarity-more-btn {
        appearance: none; border: 1px dashed var(--coach-border-l2); background: transparent;
        color: var(--coach-brand-primary); border-radius: 8px; padding: 5px 8px;
        font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer;
      }
      .amc-rarity-more-btn:hover { background: var(--coach-brand-soft); border-style: solid; border-color: var(--coach-brand-primary); }
      .amc-empty-compact { padding: 10px; font-size: 11.5px; text-align: center; }
      .amc-offered-compare-head { font-size: 12.5px; color: var(--coach-label-primary); margin: 4px 0 6px; }
      .amc-browse-divider {
        font-size: 12px; font-weight: 650; color: var(--coach-label-secondary);
        margin: 14px 0 8px; padding-top: 10px; border-top: 1px dashed var(--coach-border-l2);
      }
      .amc-aug-footnote {
        margin-top: 12px; padding: 10px 12px; border-radius: 11px;
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        font-size: 11.5px; color: var(--coach-label-secondary);
      }
      .amc-aug-footnote-title { font-weight: 650; color: var(--coach-label-primary); margin-bottom: 4px; font-size: 11.5px; }
      .amc-aug-main { display: flex; gap: 10px; min-width: 0; }
      .amc-aug-copy { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .amc-aug-title { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .amc-aug-meta { display: flex; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
      .amc-rarity { font-size: 10.5px; border: 1px solid var(--coach-border-l1); border-radius: 999px; padding: 1px 8px; color: var(--coach-label-secondary); background: var(--coach-bg-layer-1); }
      .amc-rarity-prismatic { color: var(--coach-brand-primary); border-color: rgba(79, 70, 229, 0.35); background: var(--coach-brand-soft); }
      .amc-rarity-gold { color: var(--coach-state-warn-primary); border-color: rgba(217, 119, 6, 0.3); background: var(--coach-state-warn-soft); }
      .amc-synergy { font-size: 11.5px; color: var(--coach-brand-primary); font-weight: 500; }
      .amc-synergy.is-compact { font-size: 10.5px; }
      .amc-reasons { margin: 2px 0 0; padding-left: 16px; color: var(--coach-label-secondary); font-size: 11.5px; }
      .amc-reasons.is-compact { font-size: 10.5px; padding-left: 14px; }
      .amc-reasons li { margin: 1px 0; }
      .amc-aug-actions { display: flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end; flex: none; }
      .amc-aug-actions.is-compact { justify-content: flex-start; gap: 4px; margin-top: 2px; }
      .amc-mini-button {
        appearance: none; border: 1px solid var(--coach-border-l1); background: var(--coach-bg-layer-1);
        color: var(--coach-label-secondary); border-radius: 8px; padding: 4px 9px;
        font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer;
      }
      .amc-mini-button.is-compact { padding: 2px 7px; font-size: 10.5px; border-radius: 6px; flex: 1 1 0; text-align: center; }
      .amc-mini-button.is-on { border-color: var(--coach-brand-primary); color: var(--coach-brand-primary); background: var(--coach-brand-soft); font-weight: 600; }
      .amc-mini-primary { color: var(--coach-brand-primary); border-color: rgba(79, 70, 229, 0.25); }
      .amc-transmute-badge.is-compact { font-size: 10.5px; padding: 2px 6px; }
      .amc-special-inline.is-compact { font-size: 10.5px; }
      @media (max-width: 1120px) {
        .amc-rarity-columns { grid-template-columns: 1fr; }
      }
      .amc-stage-tabs { display: inline-flex; padding: 3px; gap: 2px; background: var(--coach-bg-layer-2); border: 1px solid var(--coach-border-l1); border-radius: 9px; }
      .amc-manual-picker { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--coach-border-l1); }
      .amc-manual-picker h3 { margin: 0; font-size: 12.5px; }
      .amc-manual-help { color: var(--coach-label-secondary); font-size: 11.5px; margin: 6px 0; }
      .amc-manual-label { display: flex; flex-direction: column; gap: 4px; margin: 9px 0; color: var(--coach-label-secondary); font-size: 11.5px; }
      .amc-manual-label input, .amc-manual-label select { width: 100%; max-width: 100%; min-width: 0; box-sizing: border-box; border: 1px solid var(--coach-border-l1); border-radius: 9px; background: var(--coach-bg-base); color: var(--coach-label-primary); font: inherit; font-size: 12px; padding: 7px 10px; }
      .amc-manual-results { max-height: 230px; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 5px; }
      .amc-manual-result { display: flex; align-items: center; gap: 8px; padding: 7px; border: 1px solid var(--coach-border-l1); border-radius: 9px; background: var(--coach-bg-base); }
      .amc-manual-result-copy { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 2px; }
      .amc-manual-result-copy strong { font-size: 12px; overflow-wrap: anywhere; }
      .amc-manual-result button { flex: none; min-height: 30px; }
      .amc-manual-result button:disabled { opacity: .55; cursor: default; }
      .amc-manual-feedback { font-size: 12px; color: var(--coach-state-success-primary); margin: 8px 0 0; }
      .amc-manual-feedback.is-error { color: var(--coach-state-error-primary); }
      .amc-pick-strip { display: flex; flex-direction: column; gap: 9px; margin-bottom: 12px; }
      .amc-pick-block { border: 1px dashed var(--coach-border-l2); border-radius: 12px; padding: 10px; background: var(--coach-bg-base); }
      .amc-pick-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
      .amc-pick-label { display: block; color: var(--coach-label-secondary); font-size: 11.5px; font-weight: 500; }
      .amc-ocr-actions { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .amc-ocr-button {
        appearance: none; border: 0; background: var(--coach-brand-gradient); color: #ffffff;
        border-radius: 8px; padding: 5px 11px; font: inherit; font-size: 11.5px; font-weight: 600;
        cursor: pointer; flex: none; box-shadow: 0 2px 6px rgba(79, 70, 229, 0.24);
      }
      .amc-ocr-button:hover:not(:disabled) { filter: brightness(1.06); }
      .amc-ocr-button.is-busy { opacity: .65; cursor: progress; }
      .amc-ocr-restart-btn {
        appearance: none; border: 1px solid var(--coach-border-l2); background: var(--coach-bg-layer-1);
        color: var(--coach-label-primary); border-radius: 8px; padding: 4px 9px;
        font: inherit; font-size: 11.5px; font-weight: 550; cursor: pointer; flex: none;
      }
      .amc-ocr-restart-btn:hover:not(:disabled) { border-color: var(--coach-state-warn-primary); color: var(--coach-state-warn-primary); background: var(--coach-state-warn-soft); }
      .amc-ocr-restart-btn:disabled { opacity: .6; cursor: progress; }
      .amc-ocr-note {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        font-size: 12px; color: var(--coach-label-secondary);
        border-left: 3px solid var(--coach-brand-primary);
        padding: 7px 10px; margin-bottom: 10px; background: var(--coach-brand-soft);
        border-radius: 0 8px 8px 0;
      }
      .amc-ocr-note.is-error { border-left-color: var(--coach-state-error-primary); color: var(--coach-state-error-primary); background: var(--coach-state-error-soft); }
      .amc-ocr-inline-retry {
        appearance: none; border: 1px solid currentColor; background: transparent; color: inherit;
        border-radius: 6px; padding: 2px 8px; font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer;
      }
      .amc-chip-wrap { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
      .amc-pick-chip { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--coach-brand-primary); border-radius: 999px; padding: 3px 9px; font-size: 11.5px; background: var(--coach-bg-layer-1); }
      .amc-pick-chip-picked { border-color: var(--coach-border-l2); }
      .amc-pick-chip button { appearance: none; border: 0; background: transparent; color: var(--coach-label-secondary); cursor: pointer; padding: 0; font-size: 14px; line-height: 1; }
      .amc-dynamic-note { border-left: 3px solid var(--coach-brand-primary); padding: 7px 11px; background: var(--coach-brand-soft); color: var(--coach-label-primary); font-size: 12px; border-radius: 0 8px 8px 0; margin-bottom: 10px; }
      .amc-build { display: flex; flex-direction: column; gap: 9px; }
      .amc-build-head { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; align-items: baseline; }
      .amc-build-row { display: flex; align-items: flex-start; gap: 9px; }
      .amc-build-label { color: var(--coach-label-secondary); font-size: 11.5px; width: 32px; flex: none; padding-top: 5px; font-weight: 500; }
      .amc-item-chip { display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--coach-border-l1); border-radius: 8px; padding: 3px 8px 3px 3px; background: var(--coach-bg-base); font-size: 11.5px; }
      .amc-item-name { max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .amc-build-slim { border-top: 1px solid var(--coach-border-l1); padding-top: 8px; margin-top: 8px; display: flex; flex-direction: column; gap: 5px; }
      .amc-archetype-badges { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; font-variant-numeric: tabular-nums; }
      .amc-build-table-wrap { display: flex; flex-direction: column; gap: 6px; min-width: 0; max-width: 100%; overflow-x: auto; }
      .amc-build-table {
        width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0;
        border: 1px solid var(--coach-border-l1); border-radius: 11px; overflow: hidden;
        background: var(--coach-bg-base); font-size: 12.5px;
      }
      .amc-build-table thead th {
        text-align: left; padding: 7px 10px; font-size: 11.5px; font-weight: 650;
        color: var(--coach-label-secondary); background: var(--coach-bg-layer-2);
        border-bottom: 1px solid var(--coach-border-l1);
      }
      .amc-build-table tbody td {
        padding: 7px 10px; border-bottom: 1px solid var(--coach-border-l1); vertical-align: middle; overflow: hidden;
      }
      .amc-build-table tbody tr:last-child td { border-bottom: 0; }
      .amc-build-table tbody tr.is-starter { background: var(--coach-bg-layer-1); }
      .amc-build-stage-col { width: 96px; white-space: nowrap; color: var(--coach-label-secondary); font-weight: 600; font-size: 12px; }
      .amc-stage-text { vertical-align: middle; }
      .amc-boot-pill {
        display: inline-flex; align-items: center; margin-left: 5px; padding: 0 5px; height: 16px;
        border-radius: 999px; font-size: 10px; font-weight: 700;
        background: var(--coach-brand-soft); color: var(--coach-brand-primary); vertical-align: middle;
      }
      .amc-build-item-cell { display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; }
      .amc-build-item-name { flex: 1 1 auto; min-width: 0; font-weight: 600; color: var(--coach-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-driven-pill {
        flex: none; max-width: 112px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 650;
        background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary);
        border: 1px solid rgba(217, 119, 6, 0.35);
      }
      .amc-build-item-meta { flex: none; margin-left: 6px; display: inline-flex; align-items: center; gap: 5px; font-size: 11px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .amc-owned-badge {
        padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600;
        background: var(--coach-state-success-soft); color: var(--coach-state-success-primary);
      }
      .amc-alt-boots-note { margin: 2px 2px 0; font-size: 11.5px; color: var(--coach-label-secondary); }
      .amc-rec-item-row {
        display: flex; flex-direction: column; gap: 3px; padding: 6px 8px; border-radius: 9px;
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base); min-width: 0;
      }
      .amc-rec-item-row.is-upgrade {
        border-color: rgba(217, 119, 6, 0.5); background: var(--coach-state-warn-soft);
      }
      .amc-rec-item-row.is-synergy {
        border-color: rgba(79, 70, 229, 0.38); background: var(--coach-brand-soft);
      }
      .amc-rec-item-row.is-special {
        border-color: rgba(168, 85, 247, 0.4);
      }
      .amc-rec-item-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .amc-rec-item-rank { width: 22px; flex: none; font-size: 11px; font-weight: 700; color: var(--coach-label-tertiary); font-variant-numeric: tabular-nums; }
      .amc-rec-item-name { flex: 1 1 auto; min-width: 0; font-size: 12px; font-weight: 600; color: var(--coach-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-rec-badge {
        flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 650; white-space: nowrap;
        background: var(--coach-bg-layer-2); color: var(--coach-label-secondary);
      }
      .amc-rec-badge.is-upgrade { background: rgba(217, 119, 6, 0.16); color: var(--coach-state-warn-primary); }
      .amc-rec-badge.is-synergy { background: var(--coach-brand-soft); color: var(--coach-brand-primary); }
      .amc-rec-badge.is-special { background: rgba(168, 85, 247, 0.14); color: #7c3aed; }
      .amc-rec-badge.is-core { background: var(--coach-state-success-soft); color: var(--coach-state-success-primary); }
      .amc-rec-item-stats { flex: none; font-size: 10.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .amc-rec-item-reason { padding-left: 28px; font-size: 10.5px; color: var(--coach-label-secondary); line-height: 1.3; overflow-wrap: anywhere; }
      .amc-subsection { margin-top: 14px; }
      .amc-subsection h3 { margin: 0 0 6px; font-size: 12px; color: var(--coach-label-secondary); font-weight: 600; }
      .amc-kv-list { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; }
      .amc-kv-row { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; border-bottom: 1px solid var(--coach-border-l1); padding-bottom: 4px; }
      .amc-kv-label { color: var(--coach-label-secondary); }
      .amc-item-list { display: flex; flex-direction: column; gap: 5px; }
      .amc-item-row { display: flex; justify-content: space-between; gap: 8px; align-items: center; font-size: 11.5px; }
      .amc-empty { color: var(--coach-label-secondary); font-size: 12.5px; border: 1px dashed var(--coach-border-l2); border-radius: 12px; padding: 13px; background: var(--coach-bg-base); }
      .amc-error { border: 1px solid var(--coach-state-error-primary); color: var(--coach-state-error-primary); background: var(--coach-state-error-soft); border-radius: 12px; padding: 10px 13px; margin-bottom: 12px; font-size: 12.5px; }
      .amc-error-inline { color: var(--coach-state-error-primary); }
      .amc-overlay-bar { gap: 10px 14px; }
      .amc-toggle-inline { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--coach-label-primary); cursor: pointer; }
      .amc-toggle-inline input { accent-color: var(--coach-brand-primary); width: 15px; height: 15px; margin: 0; }
      .amc-transmute-badge {
        font-size: 11.5px; padding: 4px 8px; border-radius: 7px; margin-top: 2px;
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-layer-2); color: var(--coach-label-primary);
      }
      .amc-transmute-badge.is-worth { border-color: var(--coach-state-success-primary); color: var(--coach-state-success-primary); background: var(--coach-state-success-soft); }
      .amc-transmute-badge.is-situational { border-color: var(--coach-state-warn-primary); color: var(--coach-state-warn-primary); background: var(--coach-state-warn-soft); }
      .amc-transmute-badge.is-avoid { border-color: var(--coach-state-error-primary); color: var(--coach-state-error-primary); background: var(--coach-state-error-soft); }
      .amc-transmute-hits { color: var(--coach-label-secondary); font-weight: 400; }
      .amc-transmute-chip-btn {
        font-size: 10.5px !important; line-height: 1.2 !important; padding: 1px 6px !important;
        border-radius: 999px; border: 1px solid var(--coach-brand-primary) !important;
        color: var(--coach-brand-primary) !important; background: var(--coach-brand-soft) !important;
      }
      .amc-transmute-panel {
        border: 1.5px solid var(--coach-brand-primary); border-radius: 13px;
        background: var(--coach-bg-layer-1); padding: 13px; margin-bottom: 12px;
        box-shadow: 0 6px 18px rgba(79, 70, 229, 0.12);
      }
      .amc-transmute-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
      .amc-transmute-selected { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 6px 0; }
      .amc-transmute-filters { display: flex; gap: 5px; flex-wrap: wrap; margin: 8px 0; }
      .amc-transmute-input {
        width: 100%; height: 36px; border-radius: 9px; border: 1px solid var(--coach-border-l2);
        background: var(--coach-bg-base); color: var(--coach-label-primary); padding: 0 11px;
        font: inherit; font-size: 12.5px; margin-bottom: 8px;
      }
      .amc-transmute-grid {
        display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
        gap: 6px; max-height: 240px; overflow-y: auto; padding-right: 2px;
      }
      .amc-transmute-card {
        appearance: none; border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        color: var(--coach-label-primary); border-radius: 9px; padding: 6px 8px;
        display: flex; align-items: center; gap: 7px; text-align: left; cursor: pointer; font: inherit;
      }
      .amc-transmute-card:hover, .amc-transmute-card.is-selected { border-color: var(--coach-brand-primary); background: var(--coach-brand-soft); }
      .amc-transmute-card-copy { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
      .amc-transmute-card-copy strong { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
      .amc-root.amc-app-shell {
        display: grid;
        grid-template-columns: 220px minmax(0, 1fr);
        height: 100%;
        min-height: 0;
        overflow: hidden;
        padding: 0;
        background: var(--coach-bg-base);
      }
      .amc-sidebar {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding: 10px 12px 14px;
        background: var(--coach-bg-sidebar);
        border-right: 1px solid var(--coach-border-l1);
        overflow-y: auto;
        min-height: 0;
      }
      .amc-side-brand {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 2px 4px 11px;
        border-bottom: 1px solid var(--coach-border-l1);
        -webkit-app-region: drag;
        user-select: none;
      }
      .amc-no-drag { -webkit-app-region: no-drag; }
      .amc-side-brand .amc-brand-mark {
        width: 36px; height: 36px; border-radius: 11px; font-size: 16px; flex: none;
        display: grid; place-items: center;
        background: var(--coach-brand-gradient); color: #ffffff;
        box-shadow: inset 0 1px 0 rgba(255,255,255,0.28), 0 4px 12px rgba(79, 70, 229, 0.28);
      }
      .amc-brand-mark-sm {
        width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center;
        background: var(--coach-brand-gradient); color: #ffffff; flex: none;
      }
      .amc-side-brand-copy { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .amc-side-brand-title { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
      .amc-side-brand-copy h1 { margin: 0; font-size: 15.5px; font-weight: 750; line-height: 1.15; letter-spacing: -.01em; }
      .amc-brand-ver {
        font-size: 10px; font-weight: 650; padding: 1px 5px; border-radius: 999px;
        background: var(--coach-brand-soft); color: var(--coach-brand-primary);
        font-variant-numeric: tabular-nums;
      }
      .amc-side-nav {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 0;
        margin: 0;
        background: transparent;
        border: 0;
        box-shadow: none;
      }
      .amc-side-nav .amc-tab {
        width: 100%;
        text-align: left;
        padding: 8px 11px;
        border-radius: 10px;
        font-size: 13px;
        display: inline-flex;
        align-items: center;
        gap: 9px;
      }
      .amc-side-nav .amc-tab.is-on {
        background: var(--coach-brand-soft);
        color: var(--coach-brand-primary);
        font-weight: 650;
      }
      .amc-side-group {
        display: flex;
        flex-direction: column;
        gap: 7px;
        padding: 10px 2px 0;
        border-top: 1px solid var(--coach-border-l1);
      }
      .amc-side-label { font-size: 11px; font-weight: 600; color: var(--coach-label-tertiary); padding-left: 4px; letter-spacing: .02em; }
      .amc-side-segment { width: 100%; display: grid; grid-template-columns: 1fr 1fr; }
      .amc-side-action { width: 100%; text-align: center; justify-content: center; }
      .amc-side-hint { font-size: 11px; color: var(--coach-label-secondary); line-height: 1.35; padding: 0 2px; overflow-wrap: anywhere; }
      .amc-side-hint.is-error { color: var(--coach-state-error-primary); }
      .amc-side-footer {
        margin-top: auto;
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding-top: 10px;
        border-top: 1px solid var(--coach-border-l1);
      }
      .amc-offline-chip {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        padding: 6px 8px; border-radius: 9px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1);
        font-size: 11px; color: var(--coach-label-secondary);
      }
      .amc-offline-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .amc-mode-dot { font-style: normal; font-weight: 600; }
      .amc-mode-dot.is-offline-instant { color: var(--coach-brand-primary); }
      .amc-mode-dot.is-online { color: var(--coach-state-success-primary); }
      .amc-mode-dot.is-offline-fallback { color: var(--coach-state-warn-primary); }
      .amc-offline-mini-btn {
        appearance: none; border: 1px solid var(--coach-border-l1); background: var(--coach-bg-base);
        color: var(--coach-label-primary); width: 22px; height: 22px; border-radius: 6px;
        display: grid; place-items: center; cursor: pointer; font-size: 12px; flex: none;
      }
      .amc-offline-mini-btn:hover:not(:disabled) { border-color: var(--coach-brand-primary); color: var(--coach-brand-primary); }
      .amc-offline-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 6px 0; }
      .amc-side-theme-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .amc-main-col {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
        background: var(--coach-bg-base);
      }
      .amc-topbar {
        height: 46px;
        flex: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 0 20px;
        background: var(--coach-bg-sidebar);
        border-bottom: 1px solid var(--coach-border-l1);
        -webkit-app-region: drag;
        user-select: none;
      }
      .amc-topbar.has-wco { padding-right: 146px; }
      .amc-topbar-left { display: flex; align-items: center; gap: 9px; min-width: 0; overflow: hidden; }
      .amc-topbar-view {
        display: inline-flex; align-items: center; gap: 6px; flex: none;
        font-size: 13px; color: var(--coach-label-primary);
      }
      .amc-topbar-view svg { color: var(--coach-brand-primary); }
      .amc-topbar-sep { color: var(--coach-border-l2); font-size: 13px; flex: none; }
      .amc-topbar-hero { display: inline-flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
      .amc-avatar-xs { width: 20px; height: 20px; border-radius: 6px; flex: none; }
      .amc-topbar-hero-name { font-size: 12.5px; font-weight: 650; color: var(--coach-label-primary); white-space: nowrap; }
      .amc-topbar-hero-alias { font-size: 11.5px; color: var(--coach-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-topbar-chip {
        font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 999px; flex: none;
        background: var(--coach-bg-layer-2); color: var(--coach-label-secondary);
        border: 1px solid var(--coach-border-l1); white-space: nowrap;
      }
      .amc-topbar-chip.is-brand { background: var(--coach-brand-soft); color: var(--coach-brand-primary); border-color: transparent; }
      .amc-topbar-sub { font-size: 12px; color: var(--coach-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .amc-topbar-actions { display: inline-flex; align-items: center; gap: 6px; flex: none; -webkit-app-region: no-drag; }
      .amc-top-btn {
        appearance: none; display: inline-flex; align-items: center; gap: 5px;
        height: 28px; padding: 0 9px; border-radius: 8px;
        border: 1px solid var(--coach-border-l1); background: var(--coach-bg-layer-1);
        color: var(--coach-label-secondary); font: inherit; font-size: 11.5px; font-weight: 550;
        cursor: pointer; white-space: nowrap; transition: border-color .14s ease, color .14s ease;
      }
      .amc-top-btn:hover { border-color: var(--coach-border-l2); color: var(--coach-label-primary); }
      .amc-top-btn.is-on { border-color: var(--coach-brand-primary); background: var(--coach-brand-soft); color: var(--coach-brand-primary); font-weight: 650; }
      .amc-top-btn.is-warn { border-color: var(--coach-state-warn-primary); background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary); font-weight: 650; }
      .amc-top-btn.is-warn:hover { filter: brightness(0.96); }
      .amc-top-icon-btn { width: 28px; padding: 0; justify-content: center; }
      .amc-top-ver { font-variant-numeric: tabular-nums; }
      .amc-modal-backdrop {
        position: fixed; inset: 0; z-index: 900; display: grid; place-items: center;
        background: rgba(15, 23, 42, 0.45); backdrop-filter: blur(4px);
      }
      .amc-modal-card {
        width: min(420px, calc(100vw - 32px)); border-radius: 16px; padding: 18px;
        background: var(--coach-bg-overlay); border: 1px solid var(--coach-border-l2);
        box-shadow: 0 20px 48px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; gap: 12px;
      }
      .amc-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
      .amc-modal-brand { display: flex; align-items: center; gap: 10px; font-size: 14.5px; }
      .amc-modal-close {
        appearance: none; border: 1px solid var(--coach-border-l1); background: var(--coach-bg-layer-2);
        color: var(--coach-label-secondary); width: 26px; height: 26px; border-radius: 8px;
        cursor: pointer; display: grid; place-items: center; font-size: 12px;
      }
      .amc-modal-close:hover { color: var(--coach-label-primary); border-color: var(--coach-border-l2); }
      .amc-modal-desc { margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--coach-label-secondary); }
      .amc-modal-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 8px 10px; border-radius: 10px; background: var(--coach-bg-base); border: 1px solid var(--coach-border-l1);
      }
      .amc-modal-zoom-btns { display: inline-flex; gap: 5px; }
      .amc-modal-foot { font-size: 11px; color: var(--coach-label-tertiary); border-top: 1px solid var(--coach-border-l1); padding-top: 8px; }
      .amc-workspace {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        padding: 14px clamp(14px, 2.2vw, 24px) 36px;
      }
      .amc-bottom-tools {
        margin-top: 24px;
        padding-top: 16px;
        border-top: 1px dashed var(--coach-border-l2);
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .amc-special-panel { display: flex; flex-direction: column; gap: 8px; margin: 4px 0 6px; }
      .amc-special-block {
        border: 1.5px solid rgba(217, 119, 6, 0.35);
        background: var(--coach-state-warn-soft);
        border-radius: 12px;
        padding: 10px 12px;
      }
      .amc-special-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 12.5px; color: var(--coach-label-primary); }
      .amc-special-tag {
        font-size: 10.5px; font-weight: 650; padding: 2px 8px; border-radius: 999px;
        background: var(--coach-bg-layer-1); color: var(--coach-state-warn-primary);
        border: 1px solid rgba(217, 119, 6, 0.35);
      }
      .amc-special-desc { margin: 5px 0 8px; font-size: 11.5px; color: var(--coach-label-secondary); line-height: 1.45; }
      .amc-special-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 6px; }
      .amc-special-item {
        display: flex; align-items: center; gap: 7px; padding: 5px 8px; border-radius: 9px;
        background: var(--coach-bg-layer-1); border: 1px solid var(--coach-border-l1); min-width: 0;
      }
      .amc-special-item.is-component { border-color: var(--coach-brand-primary); box-shadow: 0 0 0 1px rgba(79, 70, 229, 0.14); }
      .amc-special-item-copy { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
      .amc-special-item-title { display: flex; align-items: center; gap: 4px; min-width: 0; }
      .amc-special-item-name { font-size: 11.5px; font-weight: 600; color: var(--coach-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .amc-special-badge {
        font-size: 9.5px; font-weight: 700; padding: 0 4px; border-radius: 4px; flex: none;
        background: var(--coach-brand-soft); color: var(--coach-brand-primary);
      }
      .amc-special-item-note { font-size: 10.5px; color: var(--coach-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .amc-special-inline {
        font-size: 11px; padding: 3px 8px; border-radius: 6px;
        background: var(--coach-state-warn-soft); color: var(--coach-state-warn-primary);
        border: 1px solid rgba(217, 119, 6, 0.25);
      }
      @media (max-width: 780px) {
        .amc-root.amc-app-shell { grid-template-columns: 1fr; overflow-y: auto; }
        .amc-sidebar { border-right: 0; border-bottom: 1px solid var(--coach-border-l1); gap: 8px; padding: 10px 12px; overflow: visible; }
        .amc-side-brand { padding-bottom: 6px; }
        .amc-side-nav { flex-direction: row; flex-wrap: wrap; }
        .amc-side-nav .amc-tab { width: auto; padding: 6px 12px; }
        .amc-side-group { flex-direction: row; flex-wrap: wrap; align-items: center; padding-top: 6px; }
        .amc-side-label { display: none; }
        .amc-side-segment, .amc-side-action { width: auto; }
        .amc-side-footer { flex-direction: row; flex-wrap: wrap; align-items: center; justify-content: space-between; margin-top: 0; padding-top: 6px; }
        .amc-workspace { height: auto; overflow: visible; padding: 12px; }
      }
      @media (max-width: 1120px) {
        .amc-hero-overview-grid { grid-template-columns: 1fr; }
        .amc-six-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      }
      @media (max-width: 980px) {
        .amc-columns, .amc-augment-layout { grid-template-columns: 1fr; }
        .amc-stat-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      }
      @media (max-width: 620px) {
        .amc-root { padding: 16px 12px 32px; }
        .amc-brand h1 { font-size: 17px; }
        .amc-loadout-top-row { grid-template-columns: 1fr; }
        .amc-six-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .amc-stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .amc-aug-row { flex-direction: column; }
        .amc-aug-actions { justify-content: flex-start; }
      }
    `;

const style = document.createElement('style');
style.textContent = CSS;
document.head.appendChild(style);
createRoot(document.getElementById('root')).render(h(Panel));
