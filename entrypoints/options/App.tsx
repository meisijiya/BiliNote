/** 设置页：模型 Profile CRUD / 知识库连接 / 偏好开关 / 数据管理 */
import { useCallback, useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import {
  Badge,
  Button,
  Card,
  Input,
  SectionTitle,
  Switch,
} from '../../components/ui';
import {
  CheckIcon,
  DatabaseIcon,
  DownloadIcon,
  EyeIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
  ZapIcon,
} from '../../components/icons';
import {
  addProfile,
  clearSttConfig,
  db,
  getPrefs,
  getProfiles,
  getSttConfig,
  removeProfile,
  saveSttConfig,
  setPrefs,
  updateProfile,
  type ModelProfile,
  type SttConfig,
} from '../../lib/storage';
import {
  buildExportPayload,
  clearExtensionData,
} from '../../lib/storage/dataManagement';
import { isSttConfig, STT_PROVIDERS, type SttProvider } from '../../lib/transcribe';
import { NOTE_STYLES, type NoteStyle } from '../../lib/summarize';
import type { ReasoningEffort } from '../../lib/llm';
import { insecureHttpError, originPattern } from '../../lib/host-permissions';
import ConnectorsSection from './ConnectorsSection';
import NotesDirSection from './NotesDirSection';

interface FormState {
  id: string | null;
  name: string;
  baseURL: string;
  apiKey: string;
  defaultModel: string;
  reasoningEffort: ReasoningEffort | '';
}

/** 设置分组锚点导航（左侧 sticky） */
const SECTIONS = [
  { id: 'sec-model', label: '模型服务' },
  { id: 'sec-connectors', label: '知识库连接' },
  { id: 'sec-notes', label: '笔记目录' },
  { id: 'sec-enhance', label: '分析增强' },
  { id: 'sec-chat', label: 'AI 答疑' },
  { id: 'sec-privacy', label: '数据边界' },
  { id: 'sec-stt', label: '语音转写' },
  { id: 'sec-data', label: '数据管理' },
] as const;

function navItemClass(active: boolean): string {
  return `block rounded-lg border-l-[3px] px-3 py-2 text-[13px] transition-colors duration-150 ${
    active
      ? 'border-brand-500 bg-brand-soft dark:bg-brand-soft-dark text-brand-600 dark:text-brand-300 font-medium'
      : 'border-transparent text-ink-2 dark:text-ink-2-dark hover:bg-surface-2 dark:hover:bg-surface-2-dark hover:text-ink dark:hover:text-ink-dark'
  }`;
}

const EMPTY_FORM: FormState = {
  id: null,
  name: '',
  baseURL: '',
  apiKey: '',
  defaultModel: '',
  reasoningEffort: '',
};

const REASONING_LABELS: Record<ReasoningEffort, string> = {
  none: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  max: '最大',
};

function maskKey(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

/**
 * 确保 baseURL 对应域名的 host 权限（须在用户手势内调用）：
 * 已授予 → true；用户拒绝或环境不支持 → false。URL 非法无法推导 pattern 时放行，
 * 交给后续连接错误提示。
 */
async function ensureHostPermission(baseURL: string): Promise<boolean> {
  const pattern = originPattern(baseURL);
  if (!pattern) return true;
  try {
    if (await browser.permissions.contains({ origins: [pattern] })) return true;
    return await browser.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

export default function App() {
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [activeId, setActiveId] = useState<string | undefined>();
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [models, setModels] = useState<string[]>([]);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // ---- 偏好开关 ----
  const [danmaku, setDanmaku] = useState(false);
  const [defaultStyle, setDefaultStyle] = useState<NoteStyle>('standard');
  const [chatAutoRecord, setChatAutoRecord] = useState(true);
  // 数据边界（ABC 混合 · C 逐项开关，默认全开 = 最小暴露基线）
  const [privSubtitles, setPrivSubtitles] = useState(true);
  const [privNote, setPrivNote] = useState(true);
  const [privMeta, setPrivMeta] = useState(true);

  const [dataBusy, setDataBusy] = useState(false);
  const [activeSection, setActiveSection] = useState<string>(SECTIONS[0].id);

  // ---- 语音转写（STT，Beta）----
  const [sttForm, setSttForm] = useState({
    provider: 'openai' as SttProvider,
    baseURL: STT_PROVIDERS.openai.baseURL,
    apiKey: '',
    model: STT_PROVIDERS.openai.model,
  });
  /** 已保存的语音转写配置（在「已保存的配置」列表中展示） */
  const [savedStt, setSavedStt] = useState<SttConfig | null>(null);
  const [sttMessage, setSttMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [sttBusy, setSttBusy] = useState(false);

  // 滚动随动高亮当前设置分组
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) setActiveSection(e.target.id);
        }
      },
      { rootMargin: '-20% 0px -65% 0px' },
    );
    for (const s of SECTIONS) {
      const el = document.getElementById(s.id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, []);

  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const reload = useCallback(async () => {
    const [p, prefs, stt] = await Promise.all([getProfiles(), getPrefs(), getSttConfig()]);
    setProfiles(p);
    setActiveId(prefs.activeProfileId ?? p[0]?.id);
    setDanmaku(prefs.includeDanmaku);
    setDefaultStyle(prefs.defaultStyle);
    setChatAutoRecord(prefs.chatAutoRecord);
    setPrivSubtitles(prefs.privacySendSubtitles);
    setPrivNote(prefs.privacySendNoteExcerpt);
    setPrivMeta(prefs.privacySendPlaybackMeta);
    if (stt) {
      setSttForm({
        provider: stt.provider ?? 'openai',
        baseURL: stt.baseURL,
        apiKey: stt.apiKey,
        model: stt.model,
      });
    }
    setSavedStt(stt ?? null);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const setField = (k: keyof FormState) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const callBg = async (msg: Record<string, unknown>) => {
    const resp = await browser.runtime.sendMessage(msg);
    if (!resp?.ok) throw new Error(resp?.error ?? '请求失败');
    return resp.data;
  };

  const onFetchModels = async () => {
    setBusy(true);
    setMessage(null);
    try {
      // 先确保该域名的 host 权限，未授予则中止（不发起任何 API 调用）
      if (!(await ensureHostPermission(form.baseURL.trim()))) {
        setMessage({ kind: 'err', text: '未获得该域名访问权限，无法连接你的模型服务' });
        return;
      }
      const list = (await callBg({
        type: 'fetchModels',
        baseURL: form.baseURL,
        apiKey: form.apiKey,
      })) as string[];
      setModels(list);
      if (list.length > 0 && !list.includes(form.defaultModel)) {
        setForm((f) => ({ ...f, defaultModel: list[0] }));
      }
      setMessage({ kind: 'ok', text: `成功拉取 ${list.length} 个模型` });
    } catch (e) {
      setModels([]);
      setMessage({
        kind: 'err',
        text: `拉取失败：${(e as Error).message}。可直接手动填写模型名。`,
      });
    } finally {
      setBusy(false);
    }
  };

  const onTest = async () => {
    setBusy(true);
    setMessage(null);
    try {
      // 先确保该域名的 host 权限，未授予则中止（不发起任何 API 调用）
      if (!(await ensureHostPermission(form.baseURL.trim()))) {
        setMessage({ kind: 'err', text: '未获得该域名访问权限，无法连接你的模型服务' });
        return;
      }
      const { latencyMs } = (await callBg({
        type: 'testConnection',
        baseURL: form.baseURL,
        apiKey: form.apiKey,
        model: form.defaultModel,
      })) as { latencyMs: number };
      setMessage({ kind: 'ok', text: `连接成功（${latencyMs}ms）` });
    } catch (e) {
      setMessage({ kind: 'err', text: `连接失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const onSave = async () => {
    if (!form.name.trim() || !form.baseURL.trim() || !form.apiKey.trim() || !form.defaultModel.trim()) {
      setMessage({ kind: 'err', text: '请完整填写名称、baseURL、API Key 与默认模型' });
      return;
    }
    // 明文 http:// 端点会泄露 Bearer Key 与课程内容：仅允许本机回环地址
    const insecure = insecureHttpError(form.baseURL.trim());
    if (insecure) {
      setMessage({ kind: 'err', text: insecure });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      // 新增配置或编辑后 origin 变化时：先申请该域名 host 权限（用户手势内），
      // 被拒绝则不保存
      if (!(await ensureHostPermission(form.baseURL.trim()))) {
        setMessage({ kind: 'err', text: '未获得该域名访问权限，无法保存配置' });
        return;
      }
      if (form.id) {
        await updateProfile(form.id, {
          name: form.name.trim(),
          baseURL: form.baseURL.trim(),
          apiKey: form.apiKey.trim(),
          defaultModel: form.defaultModel.trim(),
          reasoningEffort: form.reasoningEffort || undefined,
          models,
        });
      } else {
        await addProfile({
          name: form.name.trim(),
          baseURL: form.baseURL.trim(),
          apiKey: form.apiKey.trim(),
          defaultModel: form.defaultModel.trim(),
          reasoningEffort: form.reasoningEffort || undefined,
          models,
        });
      }
      await reload();
      setForm(EMPTY_FORM);
      setModels([]);
      setMessage({ kind: 'ok', text: '已保存' });
    } catch (e) {
      setMessage({ kind: 'err', text: `保存失败：${(e as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  const onEdit = (p: ModelProfile) => {
    setForm({
      id: p.id,
      name: p.name,
      baseURL: p.baseURL,
      apiKey: p.apiKey,
      defaultModel: p.defaultModel,
      reasoningEffort: p.reasoningEffort ?? '',
    });
    setModels(p.models);
    setMessage(null);
  };

  const onRemove = async (p: ModelProfile) => {
    if (!confirm(`确定删除配置「${p.name}」？`)) return;
    await removeProfile(p.id);
    await reload();
  };

  const onSetActive = async (id: string) => {
    await setPrefs({ activeProfileId: id });
    setActiveId(id);
  };

  // ---- 偏好开关 ----

  const onToggleDanmaku = async (v: boolean) => {
    setDanmaku(v);
    await setPrefs({ includeDanmaku: v });
  };

  const onToggleChatAutoRecord = async (v: boolean) => {
    setChatAutoRecord(v);
    await setPrefs({ chatAutoRecord: v });
  };

  // ---- 数据边界（ABC 混合 · C 逐项开关）----
  const onTogglePrivSubtitles = async (v: boolean) => {
    setPrivSubtitles(v);
    await setPrefs({ privacySendSubtitles: v });
  };
  const onTogglePrivNote = async (v: boolean) => {
    setPrivNote(v);
    await setPrefs({ privacySendNoteExcerpt: v });
  };
  const onTogglePrivMeta = async (v: boolean) => {
    setPrivMeta(v);
    await setPrefs({ privacySendPlaybackMeta: v });
  };

  // ---- 语音转写（STT，Beta）----

  const sttField = (k: 'baseURL' | 'apiKey' | 'model') => (e: { target: { value: string } }) =>
    setSttForm((f) => ({ ...f, [k]: e.target.value }));

  const onSttProvider = (provider: SttProvider) => {
    const spec = STT_PROVIDERS[provider];
    setSttForm((f) => ({ ...f, provider, baseURL: spec.baseURL, model: spec.model }));
  };

  const sttValid = isSttConfig(sttForm.baseURL, sttForm.apiKey, sttForm.model);

  const onSttTest = async () => {
    setSttBusy(true);
    setSttMessage(null);
    try {
      // 先确保该域名的 host 权限，未授予则中止（不发起任何 API 调用）
      if (!(await ensureHostPermission(sttForm.baseURL.trim()))) {
        setSttMessage({ kind: 'err', text: '未获得该域名访问权限，无法连接转写服务' });
        return;
      }
      const { latencyMs } = (await callBg({
        type: 'sttTest',
        provider: sttForm.provider,
        baseURL: sttForm.baseURL.trim(),
        apiKey: sttForm.apiKey.trim(),
        model: sttForm.model.trim(),
      })) as { latencyMs: number };
      setSttMessage({ kind: 'ok', text: `连接成功（${latencyMs}ms）` });
    } catch (e) {
      setSttMessage({ kind: 'err', text: `连接失败：${(e as Error).message}` });
    } finally {
      setSttBusy(false);
    }
  };

  const onSttSave = async () => {
    if (!sttValid) {
      setSttMessage({ kind: 'err', text: '请完整填写 baseURL、API Key 与模型' });
      return;
    }
    // 明文 http:// 端点会泄露 Bearer Key 与音频内容：仅允许本机回环地址
    const insecure = insecureHttpError(sttForm.baseURL.trim());
    if (insecure) {
      setSttMessage({ kind: 'err', text: insecure });
      return;
    }
    setSttBusy(true);
    setSttMessage(null);
    try {
      // 与模型配置一致：先申请该域名 host 权限（用户手势内），被拒绝则不保存
      if (!(await ensureHostPermission(sttForm.baseURL.trim()))) {
        setSttMessage({ kind: 'err', text: '未获得该域名访问权限，无法保存配置' });
        return;
      }
      await saveSttConfig({
        provider: sttForm.provider,
        baseURL: sttForm.baseURL.trim(),
        apiKey: sttForm.apiKey.trim(),
        model: sttForm.model.trim(),
      });
      setSavedStt({
        provider: sttForm.provider,
        baseURL: sttForm.baseURL.trim(),
        apiKey: sttForm.apiKey.trim(),
        model: sttForm.model.trim(),
      });
      setSttMessage({ kind: 'ok', text: '已保存' });
    } catch (e) {
      setSttMessage({ kind: 'err', text: `保存失败：${(e as Error).message}` });
    } finally {
      setSttBusy(false);
    }
  };

  const onSttClear = async () => {
    await clearSttConfig();
    setSttForm({
      provider: 'openai',
      baseURL: STT_PROVIDERS.openai.baseURL,
      apiKey: '',
      model: STT_PROVIDERS.openai.model,
    });
    setSavedStt(null);
    setSttMessage({ kind: 'ok', text: '已清除语音转写配置' });
  };

  // ---- 数据管理（F-08）----

  const onExport = async () => {
    setDataBusy(true);
    try {
      const [videos, subtitles, summaries, notes, noteVersions, notionMappings, chatSessions, chatTopics, chatTurns, connectorSync, studyEvents, prefs] =
        await Promise.all([
          db.videos.toArray(),
          db.subtitles.toArray(),
          db.summaries.toArray(),
          db.notes.toArray(),
          db.noteVersions.toArray(),
          db.notionMappings.toArray(),
          db.chatSessions.toArray(),
          db.chatTopics.toArray(),
          db.chatTurns.toArray(),
          db.connectorSync.toArray(),
          db.studyEvents.toArray(),
          getPrefs(),
        ]);
      // 笔记正文在笔记目录的 Markdown 文件里：导出只带元数据，避免产生第二份正文
      const payload = buildExportPayload(
        { videos, subtitles, summaries, notes, noteVersions, notionMappings, chatSessions, chatTopics, chatTurns, connectorSync, studyEvents },
        prefs,
      );
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bilinote-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setDataBusy(false);
    }
  };

  const onClearAll = async () => {
    if (
      !confirm(
        '确定清空全部本地数据？将删除分析缓存、模型配置、知识库连接凭据与目录绑定。\n\n笔记文件保留在笔记目录中，不会被删除；但目录句柄会被删除，需要重新绑定目录。',
      )
    )
      return;
    if (
      !confirm(
        '此操作不可恢复，请再次确认。清空后到「笔记目录」重新选择目录，插件会扫描已有笔记文件恢复列表。',
      )
    )
      return;
    setDataBusy(true);
    try {
      // 只删扩展数据（IndexedDB + chrome.storage），绝不碰笔记目录中的文件
      await clearExtensionData();
      location.reload();
    } finally {
      setDataBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-page dark:bg-page-dark text-ink dark:text-ink-dark text-[13px]">
      <div className="mx-auto max-w-5xl px-8 py-8">
        <header className="border-b border-line dark:border-line-dark pb-6">
          <div className="flex items-center gap-3">
            <img src="/icon/128.png" alt="BiliNote" className="h-8 w-8 rounded-[8px]" />
            <div>
              <h1 className="text-[20px] font-semibold leading-tight tracking-tight">设置</h1>
              <p className="mt-0.5 text-xs text-ink-2 dark:text-ink-2-dark">
                模型服务配置（BYOK）· 本地优先 · API Key 仅保存在本地（chrome.storage.local），不会同步也不会上传
              </p>
            </div>
          </div>
        </header>

        <div className="mt-8 flex gap-10">
          {/* 左侧锚点导航（sticky，滚动随动高亮） */}
          <aside className="sticky top-8 hidden w-[180px] shrink-0 self-start md:block">
            <nav className="space-y-0.5">
              {SECTIONS.map((s) => (
                <a
                  key={s.id}
                  href={`#${s.id}`}
                  onClick={(e) => {
                    e.preventDefault();
                    scrollToSection(s.id);
                  }}
                  className={navItemClass(activeSection === s.id)}
                >
                  {s.label}
                </a>
              ))}
            </nav>
          </aside>

          <main className="min-w-0 max-w-2xl flex-1 space-y-6">
        <section id="sec-model" className="space-y-6 scroll-mt-8">
          <Card>
            <SectionTitle icon={<DatabaseIcon />} title="已保存的配置" />
            {profiles.length === 0 && !savedStt && (
              <p className="text-sm text-ink-2 dark:text-ink-2-dark">
                还没有配置，请在下方新增。
              </p>
            )}
            <ul className="space-y-1">
              {profiles.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark"
                >
                  <input
                    type="radio"
                    name="active-profile"
                    checked={activeId === p.id}
                    onChange={() => void onSetActive(p.id)}
                    title="设为当前使用的配置"
                    className="h-4 w-4 shrink-0 accent-brand-500"
                  />
                  <div className="flex-1 min-w-0">
                    <p className="flex items-center gap-2 font-medium">
                      <span className="truncate">{p.name}</span>
                      {activeId === p.id && <Badge tone="brand">使用中</Badge>}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-ink-2 dark:text-ink-2-dark">
                      {p.baseURL} ·{' '}
                      <span className="font-mono tnum">{maskKey(p.apiKey)}</span> · 默认模型{' '}
                      {p.defaultModel}
                      {p.reasoningEffort
                        ? ` · 思考程度 ${REASONING_LABELS[p.reasoningEffort]}`
                        : ''}
                    </p>
                  </div>
                  <Button variant="link" size="sm" onClick={() => onEdit(p)}>
                    编辑
                  </Button>
                  <button
                    type="button"
                    onClick={() => void onRemove(p)}
                    className="inline-flex h-8 items-center gap-1 px-2 text-xs text-ink-2 dark:text-ink-2-dark hover:text-red-500 dark:hover:text-red-400 transition-colors cursor-pointer"
                  >
                    <Trash2Icon size={12} />
                    删除
                  </button>
                </li>
              ))}
              {savedStt && (
                <li className="flex items-center gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-surface-2 dark:hover:bg-surface-2-dark">
                  <span className="h-4 w-4 shrink-0" aria-hidden />
                  <div className="flex-1 min-w-0">
                    <p className="flex items-center gap-2 font-medium">
                      <span className="truncate">语音转写</span>
                      <Badge tone="neutral">STT</Badge>
                    </p>
                    <p className="mt-0.5 truncate text-xs text-ink-2 dark:text-ink-2-dark">
                      {STT_PROVIDERS[savedStt.provider ?? 'openai'].label} · {savedStt.baseURL} ·{' '}
                      <span className="font-mono tnum">{maskKey(savedStt.apiKey)}</span> · 模型{' '}
                      {savedStt.model}
                    </p>
                  </div>
                  <Button variant="link" size="sm" onClick={() => scrollToSection('sec-stt')}>
                    编辑
                  </Button>
                </li>
              )}
            </ul>
          </Card>
          <Card>
            <SectionTitle
              icon={<PlusIcon />}
              title={form.id ? '编辑配置' : '新增配置'}
            />
            <div className="space-y-3">
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                名称
                <Input
                  className="mt-1"
                  placeholder="如：Kimi / DeepSeek / 中转站"
                  value={form.name}
                  onChange={setField('name')}
                />
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                baseURL（OpenAI 兼容端点）
                <Input
                  className="mt-1 font-mono"
                  placeholder="如 https://api.moonshot.cn/v1 或 https://api.deepseek.com/v1"
                  value={form.baseURL}
                  onChange={setField('baseURL')}
                />
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                API Key
                <Input
                  className="mt-1 font-mono"
                  type="password"
                  placeholder="sk-..."
                  value={form.apiKey}
                  onChange={setField('apiKey')}
                />
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                默认模型
                <Input
                  className="mt-1 font-mono"
                  list="bilinote-models"
                  placeholder="点击「拉取模型列表」或手动填写，如 moonshot-v1-8k"
                  value={form.defaultModel}
                  onChange={setField('defaultModel')}
                />
                <datalist id="bilinote-models">
                  {models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                思考程度（reasoning_effort）
                <select
                  className="mt-1 w-full rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-2 py-1.5 text-xs text-ink dark:text-ink-dark outline-none"
                  value={form.reasoningEffort}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      reasoningEffort: e.target.value as ReasoningEffort | '',
                    }))
                  }
                >
                  <option value="">默认（不发送）</option>
                  <option value="none">关闭思考（none）</option>
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                  <option value="max">最大（max）</option>
                </select>
                <span className="mt-1 block text-[11px] font-normal text-ink-2 dark:text-ink-2-dark">
                  以 OpenAI 兼容字段 reasoning_effort 发送；none/max 仅部分模型支持，不支持时请保持默认。
                </span>
              </label>

              {message && (
                <p
                  className={`text-xs ${
                    message.kind === 'ok'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {message.text}
                </p>
              )}

              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || !form.baseURL || !form.apiKey}
                  onClick={() => void onFetchModels()}
                >
                  拉取模型列表
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy || !form.baseURL || !form.apiKey || !form.defaultModel}
                  onClick={() => void onTest()}
                >
                  测试连接
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void onSave()}
                >
                  <CheckIcon size={12} className="text-white" />
                  {form.id ? '保存修改' : '保存配置'}
                </Button>
                {form.id && (
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => {
                      setForm(EMPTY_FORM);
                      setModels([]);
                    }}
                  >
                    取消编辑
                  </Button>
                )}
              </div>
            </div>
          </Card>
          <p className="text-xs text-ink-2 dark:text-ink-2-dark">
            支持任意 OpenAI 兼容端点（Kimi / DeepSeek / MiniMax /
            自建中转）。新增配置时扩展会申请对应域名的访问权限，用于直接调用你配置的模型服务。
          </p>
        </section>

        <section id="sec-connectors" className="scroll-mt-8">
          <ConnectorsSection />
        </section>

        <section id="sec-notes" className="scroll-mt-8">
          <NotesDirSection />
        </section>

        <section id="sec-enhance" className="scroll-mt-8">
          <Card>
            <SectionTitle icon={<ZapIcon />} title="分析增强" />
            <div className="flex items-center justify-between gap-3">
              <p className="text-ink-2 dark:text-ink-2-dark">
                分析时附带「弹幕高光」上下文（按分钟采样，辅助定位重点片段）
              </p>
              <Switch
                checked={danmaku}
                onChange={(v) => void onToggleDanmaku(v)}
                aria-label="分析时附带弹幕高光上下文"
              />
            </div>
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-line dark:border-line-dark pt-3">
              <p className="text-ink-2 dark:text-ink-2-dark">
                默认笔记风格（同一视频的不同风格结果各自缓存，切换不覆盖）
              </p>
              <select
                value={defaultStyle}
                onChange={(e) => {
                  const next = e.target.value as NoteStyle;
                  setDefaultStyle(next);
                  void setPrefs({ defaultStyle: next });
                }}
                className="shrink-0 rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-2 py-1 text-xs text-ink dark:text-ink-dark outline-none"
              >
                {NOTE_STYLES.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.label}
                  </option>
                ))}
              </select>
            </div>
          </Card>
        </section>

        <section id="sec-chat" className="scroll-mt-8">
          <Card>
            <SectionTitle icon={<SparklesIcon />} title="AI 答疑" />
            <div className="flex items-center justify-between gap-3">
              <p className="text-ink-2 dark:text-ink-2-dark">
                完整回答后自动把问答记录到当前课程笔记（对话页可按课程临时关闭）
              </p>
              <Switch
                checked={chatAutoRecord}
                onChange={(v) => void onToggleChatAutoRecord(v)}
                aria-label="自动记录问答到课程笔记"
              />
            </div>
          </Card>
        </section>

        <section id="sec-privacy" className="scroll-mt-8">
          <Card>
            <SectionTitle icon={<EyeIcon />} title="数据边界" />
            <p className="mb-3 text-xs text-ink-2 dark:text-ink-2-dark">
              控制答疑时哪些内容可以发送给你配置的模型（默认最小暴露：仅当前问题必需的最小片段）。
              跨课程笔记与 MCP 知识源等外部数据源接入时，将按「首次使用逐源询问并记住选择」处理。
            </p>
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-ink-2 dark:text-ink-2-dark">
                  发送课程内容（字幕窗口 + 大纲/章节摘要）
                  <span className="block text-xs text-ink-3 dark:text-ink-3-dark">
                    关闭后课程内容不出本地，答疑按「无字幕」降级回答
                  </span>
                </p>
                <Switch
                  checked={privSubtitles}
                  onChange={(v) => void onTogglePrivSubtitles(v)}
                  aria-label="发送课程内容（字幕窗口 + 大纲/章节摘要）"
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="text-ink-2 dark:text-ink-2-dark">
                  发送当前笔记摘录（≤800 字）
                  <span className="block text-xs text-ink-3 dark:text-ink-3-dark">
                    仅当前课程的笔记片段，用于结合你的批注回答
                  </span>
                </p>
                <Switch
                  checked={privNote}
                  onChange={(v) => void onTogglePrivNote(v)}
                  aria-label="发送当前笔记摘录"
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="text-ink-2 dark:text-ink-2-dark">
                  发送播放元信息（视频标题 / 链接）
                  <span className="block text-xs text-ink-3 dark:text-ink-3-dark">
                    关闭后模型只知道分 P 与时间点，不知道你在看哪部视频
                  </span>
                </p>
                <Switch
                  checked={privMeta}
                  onChange={(v) => void onTogglePrivMeta(v)}
                  aria-label="发送播放元信息"
                />
              </div>
            </div>
          </Card>
        </section>

        <section id="sec-stt" className="scroll-mt-8">
          <Card>
            <SectionTitle icon={<SparklesIcon />} title="语音转写（Beta）" />
            <p className="mb-3 text-xs text-ink-2 dark:text-ink-2-dark">
              无字幕视频可走语音转写：拉取视频音轨，发送到你配置的转写服务（音频将发送至该服务）。
              支持 OpenAI 兼容端点与阿里云百炼；具体单文件 / 时长上限见厂商说明。
            </p>
            <div className="space-y-3">
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                服务商
                <select
                  className="mt-1 h-9 w-full rounded-lg border border-line-2 dark:border-line-2-dark bg-card dark:bg-card-dark px-3 text-sm text-ink dark:text-ink-dark outline-none transition-colors duration-150 focus:border-brand-500 focus:ring-2 focus:ring-brand-ring dark:focus:ring-brand-ring-dark"
                  value={sttForm.provider}
                  onChange={(e) => onSttProvider(e.target.value as SttProvider)}
                >
                  {(Object.keys(STT_PROVIDERS) as SttProvider[]).map((p) => (
                    <option key={p} value={p}>
                      {STT_PROVIDERS[p].label}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-xs font-normal text-ink-3 dark:text-ink-3-dark">
                  {STT_PROVIDERS[sttForm.provider].note}
                </span>
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                baseURL
                <Input
                  className="mt-1 font-mono"
                  placeholder={STT_PROVIDERS[sttForm.provider].baseURL}
                  value={sttForm.baseURL}
                  onChange={sttField('baseURL')}
                />
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                API Key
                <Input
                  className="mt-1 font-mono"
                  type="password"
                  placeholder="sk-..."
                  value={sttForm.apiKey}
                  onChange={sttField('apiKey')}
                />
              </label>
              <label className="block text-xs font-medium text-ink-2 dark:text-ink-2-dark">
                模型
                <Input
                  className="mt-1 font-mono"
                  placeholder={STT_PROVIDERS[sttForm.provider].model}
                  value={sttForm.model}
                  onChange={sttField('model')}
                />
              </label>

              {sttMessage && (
                <p
                  className={`text-xs ${
                    sttMessage.kind === 'ok'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {sttMessage.text}
                </p>
              )}

              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={sttBusy || !sttValid}
                  onClick={() => void onSttTest()}
                >
                  测试
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={sttBusy || !sttValid}
                  onClick={() => void onSttSave()}
                >
                  <CheckIcon size={12} className="text-white" />
                  保存
                </Button>
                <Button variant="link" size="sm" disabled={sttBusy} onClick={() => void onSttClear()}>
                  清除
                </Button>
              </div>
            </div>
          </Card>
        </section>

        <section id="sec-data" className="scroll-mt-8">
          <Card>
            <SectionTitle icon={<DownloadIcon />} title="数据管理" />
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={dataBusy}
                  onClick={() => void onExport()}
                >
                  导出全部数据
                </Button>
                <Button
                  variant="dangerGhost"
                  size="sm"
                  disabled={dataBusy}
                  onClick={() => void onClearAll()}
                >
                  <Trash2Icon size={12} />
                  清空本地数据
                </Button>
              </div>
              <p className="text-xs text-ink-2 dark:text-ink-2-dark">
                导出为 JSON（视频 / 字幕缓存 / 总结 / 笔记元数据 / 问答会话 /
                同步映射与偏好），不包含 API Key 与知识库连接凭据（Notion 令牌 /
                MCP Token / 语音转写 Key 等），也不包含笔记正文与目录句柄。
              </p>
              <p className="text-xs text-amber-600 dark:text-amber-400">
                笔记正文在笔记目录中的 Markdown 文件里，请自行备份该目录。清空本地数据只删扩展数据：笔记文件保留，但目录句柄会被删除，需要重新绑定目录后扫描恢复。
              </p>
            </div>
          </Card>
        </section>
          </main>
        </div>
      </div>
    </div>
  );
}
