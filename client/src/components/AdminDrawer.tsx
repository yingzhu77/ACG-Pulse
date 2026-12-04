import { AnimatePresence, motion } from 'framer-motion';
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { CheckCircle2, Eye, LoaderCircle, Lock, LogOut, Play, Plus, RefreshCw, RotateCcw, X } from 'lucide-react';
import type { AnalysisQueueOverview, OperationalMetrics, Source, SourcePreviewResponse } from '../services/api';
import { AdminOpsPanel } from './AdminOpsPanel';

export interface SourceDraft {
  name: string;
  game: string;
  type: string;
  uid: string;
  url: string;
  route: string;
  config: string;
  isOfficial: boolean;
}

export interface AdminDrawerProps {
  open: boolean;
  onClose: () => void;
  token: string | null;
  password: string;
  setPassword: (value: string) => void;
  onLogin: (event: React.FormEvent) => void;
  onLogout: () => void;
  sources: Source[];
  sourceDraft: SourceDraft;
  setSourceDraft: React.Dispatch<React.SetStateAction<SourceDraft>>;
  sourcePreview: SourcePreviewResponse | null;
  sourcePreviewLoading: boolean;
  sourcePreviewError: string;
  onCreateSource: (event: React.FormEvent) => void;
  onPreviewSource: () => void;
  onSeedDefaults: () => void;
  onRunCheck: () => void;
  onReanalyzeAll: () => void;
  analysisQueue: AnalysisQueueOverview | null;
  operationalMetrics: OperationalMetrics | null;
  operationalMetricsLoading: boolean;
  operationalMetricsError: string;
  onRefreshOperationalMetrics: () => void;
  onRetryAnalysisTask: (id: string) => void;
  onRetryFailedAnalysisTasks: () => void;
  onToggleSource: (id: string) => void;
  followUrl: string;
  setFollowUrl: (value: string) => void;
  followName: string;
  setFollowName: (value: string) => void;
  onFollowUrl: (event: React.FormEvent) => void;
  bilibiliCookie: string;
  setBilibiliCookie: (value: string) => void;
  onSaveCookie: () => void;
}

function LatestSourceCheck({ source }: { source: Source }) {
  const check = source.latestCheck;
  const time = check?.checkedAt ?? source.lastCheckedAt;
  if (!time) return <span>尚未检查</span>;
  const status = check?.status ?? source.healthStatus;
  const label = { healthy: '成功', degraded: '降级', failed: '失败', unknown: '未知' }[status];
  const checkedAt = new Date(time).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
  return (
    <>
      <span>{checkedAt} · 检查{label}{check?.isBackfill && ' · 首次回填'}</span>
      {check?.parsedCount == null
        ? <span>本次暂无计数</span>
        : <span className={check.parsedCount === 0 ? 'empty-check' : undefined}>
            解析 {check.parsedCount} · 新增 {check.newCount ?? '—'} · 修订 {check.revisedCount ?? '—'}
          </span>}
    </>
  );
}

function SourcePreviewPanel({
  preview,
  loading,
  error
}: {
  preview: SourcePreviewResponse | null;
  loading: boolean;
  error: string;
}) {
  if (loading) {
    return (
      <div className="source-preview-message" role="status" aria-live="polite">
        正在试抓取数据源，通常需要几秒钟；上游较慢时可能需要等待数十秒。
      </div>
    );
  }

  if (error) {
    return (
      <div className="source-preview-message error" role="alert">
        <strong>预览失败</strong>
        <span>{error}</span>
      </div>
    );
  }

  if (!preview) return null;

  return (
    <div className="source-preview-result" aria-live="polite">
      <div className="source-preview-summary">
        <strong>共抓到 {preview.totalFetched} 条，展示前 {preview.items.length} 条</strong>
        {preview.truncated && <span>内容已截断用于预览</span>}
      </div>
      {preview.warnings.map(warning => (
        <p key={warning} className="source-preview-warning">{warning}</p>
      ))}
      <div className="source-preview-list">
        {preview.items.map(item => (
          <a key={`${item.url}-${item.title}`} href={item.url} target="_blank" rel="noreferrer" className="source-preview-item">
            <div>
              <strong>{item.title}</strong>
              <span>{item.itemKind} · {item.authorName || '未知作者'}{item.publishedAt ? ` · ${new Date(item.publishedAt).toLocaleString()}` : ''}</span>
            </div>
            <p>{item.contentSnippet || '暂无摘要'}</p>
          </a>
        ))}
      </div>
    </div>
  );
}

export function AdminDrawer(props: AdminDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const drawer = drawerRef.current;
    if (!props.open || !drawer) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Keep the console's live status toast available while making the reading UI inert.
    const background = Array.from(drawer.closest('.game-pulse-shell')?.querySelectorAll<HTMLElement>(
      ':scope > .workspace-layout:not([inert]), :scope > .workspace-skip:not([inert])'
    ) ?? []);
    drawer.inert = false;
    for (const element of background) element.inert = true;
    return () => {
      drawer.inert = true;
      for (const element of background) element.inert = false;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [props.open]);

  useLayoutEffect(() => {
    const drawer = drawerRef.current;
    if (!props.open || !drawer) return;
    const initial = drawer.querySelector<HTMLElement>('input[type="password"]') ?? drawer.querySelector('button');
    initial?.focus({ preventScroll: true });
  }, [props.open, props.token]);

  function onDialogKey(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
      'button:enabled, a[href], input:enabled, select:enabled, textarea:enabled, summary'
    )).filter(el => el.tabIndex >= 0 && el.getClientRects().length);
    const first = stops[0], last = stops.at(-1);
    if (event.shiftKey ? event.target === first : event.target === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }
  const failedTaskCount = props.analysisQueue
    ? props.analysisQueue.counts.failed || 0
    : undefined;

  return (
    <AnimatePresence>
      {props.open && (
        <motion.div className="drawer-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <motion.aside
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-drawer-heading"
            onKeyDown={onDialogKey}
            initial={{ x: 420 }}
            animate={{ x: 0 }}
            exit={{ x: 420 }}
            transition={{ type: 'spring', damping: 28, stiffness: 260 }}
            className="admin-drawer"
          >
            <div className="drawer-heading">
              <div>
                <p>Private Console</p>
                <h2 id="admin-drawer-heading">Game Pulse 后台</h2>
              </div>
              <button onClick={props.onClose} className="icon-button" aria-label="关闭">
                <X className="h-4 w-4" />
              </button>
            </div>

            {!props.token ? (
              <form onSubmit={props.onLogin} className="admin-form">
                <label htmlFor="admin-login-password">管理员密码</label>
                <input
                  id="admin-login-password"
                  type="password"
                  autoComplete="current-password"
                  value={props.password}
                  onChange={event => props.setPassword(event.target.value)}
                  className="admin-input"
                />
                <button className="action-button primary">
                  <Lock className="h-4 w-4" />
                  解锁后台
                </button>
              </form>
            ) : (
              <div className="drawer-stack">
                <div className="drawer-actions">
                  <button onClick={props.onSeedDefaults} className="action-button">
                    <Plus className="h-4 w-4" />
                    准备默认源
                  </button>
                  <button onClick={props.onRunCheck} className="action-button primary">
                    <Play className="h-4 w-4" />
                    手动检查
                  </button>
                  <button onClick={props.onReanalyzeAll} className="action-button">
                    <RefreshCw className="h-4 w-4" />
                    重新分类
                  </button>
                  <button onClick={props.onLogout} className="action-button">
                    <LogOut className="h-4 w-4" />
                    退出
                  </button>
                </div>

                <AdminOpsPanel
                  metrics={props.operationalMetrics}
                  loading={props.operationalMetricsLoading}
                  error={props.operationalMetricsError}
                  onRefresh={props.onRefreshOperationalMetrics}
                />

                <div className="drawer-card">
                  <div className="queue-heading">
                    <h3>AI 分析队列</h3>
                    {failedTaskCount === undefined ? (
                      <span className="queue-heading-status">读取队列...</span>
                    ) : failedTaskCount > 0 ? (
                      <button
                        onClick={props.onRetryFailedAnalysisTasks}
                        className="action-button queue-retry-button"
                        type="button"
                      >
                        <RotateCcw className="h-4 w-4" />
                        重试失败任务
                      </button>
                    ) : (
                      <span className="queue-heading-status healthy" role="status" aria-live="polite">
                        <CheckCircle2 className="h-4 w-4" />
                        无失败任务
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginTop: 10 }}>
                    {['pending', 'running', 'completed', 'failed'].map(status => (
                      <div key={status} className="queue-stat">
                        <span>{status}</span>
                        <strong>{props.analysisQueue?.counts[status] || 0}</strong>
                      </div>
                    ))}
                  </div>
                  <div style={{ marginTop: 10, display: 'grid', gap: 8 }}>
                    {(props.analysisQueue?.recentTasks || []).slice(0, 5).map(task => (
                      <div key={task.id} className="queue-task-row">
                        <div>
                          <p>{task.feedItem.title}</p>
                          <span>
                            {task.status} · {task.retryCount}/{task.maxRetries} · {task.feedItem.source.name}
                          </span>
                          {task.lastError && <em>{task.lastError}</em>}
                        </div>
                        {task.status === 'failed' && (
                          <button onClick={() => props.onRetryAnalysisTask(task.id)} type="button" className="icon-button" aria-label="重试任务">
                            <RotateCcw className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    ))}
                    {!props.analysisQueue?.recentTasks.length && (
                      <p style={{ color: 'var(--text-soft)', fontSize: 13, margin: 0 }}>暂无分析任务</p>
                    )}
                  </div>
                </div>

                <form onSubmit={props.onCreateSource} className="drawer-card">
                  <h3>添加权威 UP / 官方源</h3>
                  <div className="form-grid">
                    <input value={props.sourceDraft.name} onChange={event => props.setSourceDraft(prev => ({ ...prev, name: event.target.value }))} placeholder="源名称" className="admin-input" />
                    <input value={props.sourceDraft.game} onChange={event => props.setSourceDraft(prev => ({ ...prev, game: event.target.value }))} placeholder="游戏" className="admin-input" />
                    <select value={props.sourceDraft.type} onChange={event => props.setSourceDraft(prev => ({ ...prev, type: event.target.value }))} className="admin-input">
                      <option value="bilibili_video">B站投稿</option>
                      <option value="rsshub">RSSHub</option>
                      <option value="rss">RSS</option>
                      <option value="official_site">官网</option>
                    </select>
                    <input value={props.sourceDraft.uid} onChange={event => props.setSourceDraft(prev => ({ ...prev, uid: event.target.value }))} placeholder="B站 UID" className="admin-input" />
                    <input value={props.sourceDraft.url} onChange={event => props.setSourceDraft(prev => ({ ...prev, url: event.target.value }))} placeholder="URL" className="admin-input wide" />
                    <input value={props.sourceDraft.route} onChange={event => props.setSourceDraft(prev => ({ ...prev, route: event.target.value }))} placeholder="RSSHub route" className="admin-input wide" />
                  </div>
                  <label className="check-line">
                    <input type="checkbox" checked={props.sourceDraft.isOfficial} onChange={event => props.setSourceDraft(prev => ({ ...prev, isOfficial: event.target.checked }))} />
                    官方源
                  </label>
                  <details className="source-config">
                    <summary>采集配置（可选）</summary>
                    <textarea
                      aria-label="采集配置 JSON"
                      className="admin-input"
                      spellCheck={false}
                      rows={3}
                      value={props.sourceDraft.config}
                      placeholder={props.sourceDraft.type === 'official_site'
                        ? '{"articleSelector": ".news-item", "linkSelector": "a"}'
                        : '{"fetchTimeoutMs": 30000}'}
                      onChange={event => props.setSourceDraft(prev => ({ ...prev, config: event.target.value }))}
                    />
                  </details>
                  <div className="source-form-actions">
                    <button
                      className="action-button"
                      type="button"
                      onClick={props.onPreviewSource}
                      disabled={props.sourcePreviewLoading}
                      aria-busy={props.sourcePreviewLoading}
                    >
                      {props.sourcePreviewLoading ? <LoaderCircle className="h-4 w-4 spin-active" /> : <Eye className="h-4 w-4" />}
                      {props.sourcePreviewLoading ? '试抓取中' : '测试预览'}
                    </button>
                      <button className="action-button primary" disabled={props.sourcePreviewLoading}>
                      <Plus className="h-4 w-4" />
                      添加源
                    </button>
                  </div>
                  <SourcePreviewPanel
                    preview={props.sourcePreview}
                    loading={props.sourcePreviewLoading}
                    error={props.sourcePreviewError}
                  />
                </form>

                <form onSubmit={props.onFollowUrl} className="drawer-card">
                  <h3>关注 B站 UP主</h3>
                  <p style={{ color: 'var(--text-soft)', fontSize: 13, margin: '0 0 10px' }}>
                    粘贴 B站空间链接，自动解析 UID
                  </p>
                  <div className="form-grid">
                    <input
                      value={props.followUrl}
                      onChange={event => props.setFollowUrl(event.target.value)}
                      placeholder="https://space.bilibili.com/652239032"
                      className="admin-input wide"
                    />
                    <input
                      value={props.followName}
                      onChange={event => props.setFollowName(event.target.value)}
                      placeholder="名称（可选，如 IGN中国）"
                      className="admin-input wide"
                    />
                  </div>
                  <button className="action-button primary">
                    <Plus className="h-4 w-4" />
                    添加关注
                  </button>
                </form>

                <div className="drawer-card">
                  <h3>B站备用 Cookie（可选）</h3>
                  <p style={{ color: 'var(--text-soft)', fontSize: 13, margin: '0 0 10px' }}>
                    主采集由自建 RSSHub 使用服务器根目录 .env 中的 BILIBILI_COOKIE。此处仅用于直连备用（默认关闭）和头像获取；获取方法：F12 → Application → Cookies → 复制 SESSDATA、bili_jct、DedeUserID
                  </p>
                  <textarea
                    value={props.bilibiliCookie}
                    onChange={event => props.setBilibiliCookie(event.target.value)}
                    placeholder="SESSDATA=xxx; bili_jct=xxx; DedeUserID=xxx"
                    className="admin-input wide"
                    rows={3}
                    style={{ fontFamily: 'monospace', fontSize: 12 }}
                  />
                  <button onClick={props.onSaveCookie} className="action-button primary" style={{ marginTop: 8 }}>
                    保存备用 Cookie
                  </button>
                </div>

                <div className="source-admin-list">
                  {props.sources.map(source => (
                    <div key={source.id} className="source-admin-row">
                      <div>
                        <p>{source.name}</p>
                        <span>{source.game} · {source.type} · {source._count?.feedItems || 0} 条</span>
                        <LatestSourceCheck source={source} />
                      </div>
                      <button onClick={() => props.onToggleSource(source.id)} className={source.enabled ? 'enabled' : ''}>
                        {source.enabled ? '启用' : '暂停'}
                      </button>
                      {source.lastError && <em>{source.lastError}</em>}
                      {source.configWarnings?.map(warning => <em key={warning}>{warning}</em>)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
