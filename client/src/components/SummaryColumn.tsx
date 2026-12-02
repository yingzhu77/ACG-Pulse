import { useMemo } from 'react';
import { eventPath, followInApp } from '../lib/readingNavigation';
import { Flame, Gauge } from 'lucide-react';
import type { PublicStats, Source, Story } from '../services/api';
import { sourceNames } from '../constants';
import { importanceLabel, formatClock } from '../utils/format';
import { pageMergePercentage } from '../utils/stats';
import { SourceIcon } from './SourceIcon';
import { SummaryMetric } from './SummaryMetric';
import { Tag } from './Tag';

const SUMMARY_TZ = 'Asia/Shanghai';

function dateKeyInTz(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SUMMARY_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const y = parts.find(part => part.type === 'year')?.value || '';
  const m = parts.find(part => part.type === 'month')?.value || '';
  const d = parts.find(part => part.type === 'day')?.value || '';
  return `${y}-${m}-${d}`;
}

export interface SummaryColumnProps {
  stats: PublicStats | null;
  sources: Source[];
  health: { healthy: number; degraded: number; failed: number; unknown: number };
  stories: Story[];
  hotStories?: Story[];
  navigate: (path: string) => void;
}

export function SummaryColumn(props: SummaryColumnProps) {
  // 今日热门：游戏资讯来源组中的最新 10 条；选中游戏时只看该游戏。
  const hotStories = useMemo(() => {
    const todayKey = dateKeyInTz(new Date().toISOString());
    return (props.hotStories ?? [])
      .filter(story => dateKeyInTz(story.publishedAt || story.createdAt) === todayKey)
      .sort((a, b) => {
        const bTime = new Date(b.publishedAt || b.createdAt).getTime();
        const aTime = new Date(a.publishedAt || a.createdAt).getTime();
        return bTime - aTime;
      })
      .slice(0, 10);
  }, [props.hotStories]);
  const activeSourceNote = props.health.degraded > 0
    ? `${props.health.healthy} 健康 · ${props.health.degraded} 降级`
    : `${props.health.healthy} 健康`;

  return (
    <aside className="summary-column">
      <section className="glass-panel summary-panel">
        <div className="panel-heading compact">
          <h2>今日摘要</h2>
          <Gauge className="h-4 w-4" />
        </div>
        <div className="metric-grid">
          <SummaryMetric label="情报总数" value={props.stats?.total || 0} note="公开主流" tone="blue" />
          <SummaryMetric label="高重要情报" value={props.stats?.high || 0} note="high" tone="pink" />
          <SummaryMetric label="今日热门" value={props.hotStories ? hotStories.length : '—'} note="游戏资讯" tone="cyan" />
          <SummaryMetric label="活跃来源" value={props.sources.length} note={activeSourceNote} tone="amber" />
          <SummaryMetric label="已分析情报" value={props.stats?.analyzedCount ?? '—'} note="含规则兜底" tone="violet" />
          <SummaryMetric label="本页合并比例" value={pageMergePercentage(props.stories)} suffix="%" note="合并减少的条数 ÷ 本页原文数" tone="green" />
        </div>
      </section>

      {hotStories.length > 0 && (
        <section className="glass-panel hot-panel">
          <div className="panel-heading compact">
            <h2><Flame className="h-4 w-4" style={{ display: 'inline', verticalAlign: '-3px', marginRight: 4 }} />今日热门</h2>
          </div>
          <div className="notice-list">
            {hotStories.map(story => (
              <a key={story.id} href={eventPath(story.id)} onClick={event => followInApp(event, props.navigate)} className="notice-row">
                <span>{formatClock(story.publishedAt || story.createdAt)}</span>
                <b>{sourceNames[story.sources[0]?.sourceType] || story.sources[0]?.sourceName || '来源'}</b>
                <em>{story.canonicalTitle}</em>
              </a>
            ))}
          </div>
        </section>
      )}

      <section className="glass-panel notice-panel">
        <div className="panel-heading compact">
          <h2>实时通知</h2>
        </div>
        <div className="notice-list">
          {props.stories.slice(0, 10).map(story => (
            <a key={story.id} href={eventPath(story.id)} onClick={event => followInApp(event, props.navigate)} className="notice-row">
              <span>{formatClock(story.publishedAt || story.createdAt)}</span>
              <b>{sourceNames[story.sources[0]?.sourceType] || story.sources[0]?.sourceName || '来源'}</b>
              <em>{story.canonicalTitle}</em>
              <Tag tone={story.importance}>{importanceLabel(story.importance)}</Tag>
            </a>
          ))}
        </div>
      </section>

      <section className="glass-panel health-panel">
        <div className="panel-heading compact">
          <h2>源健康</h2>
          <span>{props.health.healthy}/{props.sources.length} 正常 · {props.health.degraded} 降级</span>
        </div>
        <div className="health-list" style={{ maxHeight: '240px', overflowY: 'auto' }}>
          {props.sources.map(source => (
            <div
              key={source.id}
              className="health-row"
              title={`${source.name}\n类型: ${source.type}\n游戏: ${source.game || '通用'}\n状态: ${source.healthStatus}\n最后成功: ${source.lastSuccessAt ? new Date(source.lastSuccessAt).toLocaleString('zh-CN') : '未同步'}${source.lastError ? '\n错误: ' + source.lastError.slice(0, 100) : ''}`}
            >
              <span className="source-square">
                <SourceIcon type={source.type} />
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{source.name}</b>
                <span style={{ fontSize: '0.65rem', color: 'rgba(255,255,255,0.4)' }}>
                  {source.lastSuccessAt ? new Date(source.lastSuccessAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '未同步'}
                </span>
              </div>
              <div className="health-track">
                <span style={{
                  width: source.healthStatus === 'healthy' ? '100%' : source.healthStatus === 'degraded' ? '60%' : source.healthStatus === 'failed' ? '42%' : '30%',
                  backgroundColor: source.healthStatus === 'healthy' ? '#6bd69a' : source.healthStatus === 'degraded' ? '#f0ad4e' : source.healthStatus === 'failed' ? '#ff6b6b' : 'rgba(255,255,255,0.2)'
                }} />
              </div>
              <em style={{
                color: source.healthStatus === 'healthy' ? '#6bd69a' : source.healthStatus === 'degraded' ? '#f0ad4e' : source.healthStatus === 'failed' ? '#ff6b6b' : 'rgba(255,255,255,0.3)',
                fontSize: '0.7rem'
              }}>{source.healthStatus === 'healthy' ? '✓' : source.healthStatus === 'failed' ? '✗' : source.healthStatus === 'degraded' ? '!' : '–'}</em>
            </div>
          ))}
        </div>
      </section>
    </aside>
  );
}
