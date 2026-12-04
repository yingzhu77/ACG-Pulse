import { z } from 'zod';

// --- Enums ---

export const SourceTypeEnum = z.enum([
  'rss',
  'rsshub',
  'bilibili_video',
  'official_site',
  'trend'
]);

export const FeedItemKindEnum = z.enum([
  'official_post',
  'creator_video',
  'trend',
  'forum_thread'
]);

export const AnalysisCategoryEnum = z.enum([
  'announcement',
  'event',
  'version',
  'character',
  'pv',
  'game_music',
  'music',
  'community',
  'enforcement',
  'creator_video',
  'trailer',
  'movie_trailer',
  'other'
]);

export const ImportanceEnum = z.enum(['low', 'medium', 'high']);
export const VisibilityEnum = z.enum(['public', 'muted', 'hidden']);

// --- Helper ---

const optionalTrimmedString = z.preprocess(
  (v) => {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    return s || undefined;
  },
  z.string().optional()
);

const optionalNullableTrimmedString = z.preprocess(
  (v) => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s || null;
  },
  z.string().nullable()
);

const booleanLike = z.preprocess(
  (v) => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === 'true') return true;
      if (s === 'false') return false;
    }
    return v;
  },
  z.boolean()
);

const sourceConfigString = z.preprocess(
  (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string') return v.trim() || null;
    return v;
  },
  z.union([z.string(), z.unknown()]).nullable()
).transform((value, ctx): string | null => {
  if (value === null) return null;

  let parsed: unknown;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'config must be valid JSON' });
      return z.NEVER;
    }
  } else {
    parsed = value;
  }

  const result = SourceConfigSchema.safeParse(parsed);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const path = issue.path.length ? `${issue.path.join('.')}: ` : '';
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${path}${issue.message}` });
    }
    return z.NEVER;
  }
  return JSON.stringify(result.data);
});

export const SourceConfigSchema = z.object({
  itemKind: FeedItemKindEnum.optional(),
  route: z.string().trim().min(1).optional(),
  routeFallbacks: z.array(z.string().trim().min(1)).max(20).optional(),
  rssHubRoutes: z.array(z.string().trim().min(1)).max(20).optional(),
  rssHubBaseUrls: z.array(z.string().trim().min(1)).max(10).optional(),
  fetchTimeoutMs: z.number().int().min(5_000).max(120_000).optional(),
  directApiFallback: booleanLike.optional(),
  includeDynamic: booleanLike.optional(),
  tags: z.array(z.string().trim().min(1)).max(20).optional(),
  authorUrl: z.string().trim().min(1).optional(),
  articleSelector: z.string().trim().min(1).optional(),
  titleSelector: z.string().trim().min(1).optional(),
  linkSelector: z.string().trim().min(1).optional(),
  dateSelector: z.string().trim().min(1).optional(),
  urlPattern: z.string().trim().min(1).refine(value => {
    try { new RegExp(value); return true; } catch { return false; }
  }, 'urlPattern must be a valid regular expression').optional()
}).passthrough();

// RSSHub and Bilibili both pass their feeds through the RSS adapter.
const rssKeys = ['fetchTimeoutMs', 'authorUrl'];
const rssHubKeys = [...rssKeys, 'route', 'routeFallbacks', 'rssHubBaseUrls'];
const adapterKeys: Record<z.infer<typeof SourceTypeEnum>, string[]> = {
  rss: rssKeys,
  rsshub: rssHubKeys,
  bilibili_video: [...rssHubKeys, 'rssHubRoutes', 'directApiFallback', 'includeDynamic'],
  official_site: ['articleSelector', 'titleSelector', 'linkSelector', 'dateSelector', 'urlPattern', 'authorUrl'],
  trend: []
};

interface ConfigDraft { type: string; config: string | null }

function configObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Old sources stay editable. Only a newly introduced incompatibility blocks a write. */
export function sourceConfigWarnings(draft: ConfigDraft, previous?: ConfigDraft): string[] {
  if (!draft.config) return [];
  const type = SourceTypeEnum.safeParse(draft.type);
  if (!type.success) return ['来源类型无法识别'];
  const config = configObject(draft.config);
  if (!config) return ['采集配置应为有效的 JSON 对象'];
  const oldConfig = previous?.type === draft.type ? configObject(previous.config) : null;
  const supported = new Set(['itemKind', 'tags', ...adapterKeys[type.data]]);
  const warnings: string[] = [];
  for (const key of Object.keys(config)) {
    if (supported.has(key)) continue;
    if (oldConfig && Object.hasOwn(oldConfig, key) && JSON.stringify(oldConfig[key]) === JSON.stringify(config[key])) continue;
    const label = /^[a-zA-Z_][\w.-]{0,48}$/.test(key) ? key : '（字段名异常）';
    warnings.push(Object.hasOwn(SourceConfigSchema.shape, key)
      ? `${draft.type} 不支持配置字段 ${label}`
      : `未知配置字段 ${label}，请检查拼写`);
  }
  return warnings;
}

// --- Admin: Source CRUD ---

export const CreateSourceSchema = z.object({
  name: z.string().trim().min(1, 'name is required'),
  type: SourceTypeEnum,
  game: z.string().trim().min(1, 'game is required'),
  url: optionalNullableTrimmedString,
  uid: optionalNullableTrimmedString,
  route: optionalNullableTrimmedString,
  isOfficial: booleanLike.default(false),
  followed: booleanLike.default(false),
  enabled: booleanLike.default(true),
  priority: z.number().int().min(0).max(100).default(50),
  config: sourceConfigString
});

const previewGame = z.preprocess(
  (v) => {
    if (v === undefined || v === null) return '';
    return String(v).trim();
  },
  z.string()
);

export const SourcePreviewSchema = CreateSourceSchema.extend({
  // Existing followed sources may have game=''; preview must not require a backfill.
  game: previewGame,
  limit: z.preprocess(
    (v) => {
      if (v === undefined || v === null || v === '') return 5;
      const n = Number(v);
      return Number.isFinite(n) ? n : 5;
    },
    z.number().int().min(1).max(10).default(5)
  )
});

export const UpdateSourceSchema = z.object({
  name: z.string().trim().min(1, 'name is required').optional(),
  type: SourceTypeEnum.optional(),
  game: z.string().trim().min(1, 'game is required').optional(),
  url: optionalNullableTrimmedString.optional(),
  uid: optionalNullableTrimmedString.optional(),
  route: optionalNullableTrimmedString.optional(),
  isOfficial: booleanLike.optional(),
  followed: booleanLike.optional(),
  enabled: booleanLike.optional(),
  priority: z.number().int().min(0).max(100).optional(),
  config: sourceConfigString.optional()
});

export type CreateSourceInput = z.infer<typeof CreateSourceSchema>;
export type SourcePreviewInput = z.infer<typeof SourcePreviewSchema>;
export type UpdateSourceInput = z.infer<typeof UpdateSourceSchema>;

// --- Admin: Follow URL ---

export const FollowUrlSchema = z.object({
  url: z.string().trim().min(1, 'url is required'),
  name: optionalTrimmedString
});

export type FollowUrlInput = z.infer<typeof FollowUrlSchema>;

// --- Admin: Reanalyze ---

export const ReanalyzeSchema = z.object({
  limit: z.preprocess(
    (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 100;
    },
    z.number().int().min(1).max(500).default(100)
  )
});

export type ReanalyzeInput = z.infer<typeof ReanalyzeSchema>;

// --- Admin: Hide Item ---

export const HideItemSchema = z.object({
  hidden: z.boolean()
});

export type HideItemInput = z.infer<typeof HideItemSchema>;

// --- Admin: Login ---

export const LoginSchema = z.object({
  password: z.string().min(1, 'password is required')
});

export type LoginInput = z.infer<typeof LoginSchema>;

// --- Admin: Settings ---

// Internal keys such as COMMUNITY_SOURCE_HEALTH must stay outside the admin settings API.
export const EDITABLE_SETTING_KEYS = ['BILIBILI_COOKIE'] as const;

export const UpdateSettingsSchema = z.object({
  BILIBILI_COOKIE: z.string()
}).strict();

export type EditableSettingKey = typeof EDITABLE_SETTING_KEYS[number];
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsSchema>;

export function isEditableSettingKey(key: string): key is EditableSettingKey {
  return (EDITABLE_SETTING_KEYS as readonly string[]).includes(key);
}

// --- Public: Query filters ---

export const PublicItemsQuerySchema = z.object({
  page: z.preprocess(
    (v) => Math.max(1, parseInt(String(v ?? '1'), 10) || 1),
    z.number().int().min(1)
  ),
  limit: z.preprocess(
    (v) => Math.min(60, Math.max(1, parseInt(String(v ?? '24'), 10) || 24)),
    z.number().int().min(1).max(60)
  ),
  game: z.string().optional(),
  sourceId: z.string().optional(),
  itemKind: z.string().optional(),
  category: z.string().optional(),
  importance: z.string().optional(),
  visibility: z.string().optional(),
  official: z.string().optional(),
  q: z.string().optional()
});

export type PublicItemsQuery = z.infer<typeof PublicItemsQuerySchema>;

export const PublicStoriesQuerySchema = z.object({
  page: z.preprocess(
    (v) => Math.max(1, parseInt(String(v ?? '1'), 10) || 1),
    z.number().int().min(1)
  ),
  limit: z.preprocess(
    (v) => Math.min(60, Math.max(1, parseInt(String(v ?? '24'), 10) || 24)),
    z.number().int().min(1).max(60)
  ),
  game: z.union([z.string(), z.array(z.string())]).optional(),
  sourceId: z.string().optional(),
  itemKind: z.string().optional(),
  category: z.union([z.string(), z.array(z.string())]).optional(),
  importance: z.union([z.string(), z.array(z.string())]).optional(),
  visibility: z.string().optional(),
  official: z.string().optional(),
  q: z.string().optional(),
  followGroup: z.string().optional(),
  sourceUid: z.union([z.string(), z.array(z.string())]).optional(),
  includeFacets: z.preprocess(
    (v) => String(v ?? 'true') !== 'false',
    z.boolean()
  )
});

export type PublicStoriesQuery = z.infer<typeof PublicStoriesQuerySchema>;

// --- Admin: Items query ---

export const AdminItemsQuerySchema = z.object({
  page: z.preprocess(
    (v) => Math.max(1, parseInt(String(v ?? '1'), 10) || 1),
    z.number().int().min(1)
  ),
  limit: z.preprocess(
    (v) => Math.min(80, Math.max(1, parseInt(String(v ?? '30'), 10) || 30)),
    z.number().int().min(1).max(80)
  ),
  hidden: z.string().optional()
});

export type AdminItemsQuery = z.infer<typeof AdminItemsQuerySchema>;

// --- Notification query ---

export const NotificationQuerySchema = z.object({
  page: z.preprocess(
    (v) => Math.max(1, parseInt(String(v ?? '1'), 10) || 1),
    z.number().int().min(1)
  ),
  limit: z.preprocess(
    (v) => Math.min(100, Math.max(1, parseInt(String(v ?? '50'), 10) || 50)),
    z.number().int().min(1).max(100)
  ),
  unreadOnly: z.string().optional()
});

export type NotificationQuery = z.infer<typeof NotificationQuerySchema>;

// --- Type guard utility ---

/**
 * Parse and validate request data. Returns parsed data or throws with 400-friendly message.
 */
export function validateOrThrow<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
  label = 'input'
): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .map(i => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Validation failed for ${label}: ${issues}`);
  }
  return result.data;
}
