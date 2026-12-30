import {useEffect, useState} from 'react';
import {Button} from '@heroui/react';
import {api, EmailLink, useMutation, useQuery} from './email-hooks';
import surface from '../demos/DemoSurface.module.css';
import EmailPreferenceSwitch from '../reader/EmailPreferenceSwitch';
import '../reader/reader.css';

const categories = [
  {key: 'commentReply' as const, label: '评论回复'},
  {key: 'likes' as const, label: '点赞'},
  {key: 'newComment' as const, label: '新评论', adminOnly: true},
  {key: 'newsletter' as const, label: 'Newsletter'},
] as const;

type Category = typeof categories[number];

function UnsubscribeView({token, category}: {token: string; category?: Category}) {
  const preferences = useQuery(api.emailPreferences.getByToken, {token});
  const update = useMutation(api.emailPreferences.updateByToken);
  const unsubscribe = useMutation(api.emailPreferences.unsubscribeByToken);
  type PreferencePatch = Omit<Parameters<typeof update>[0], 'token'>;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  // A scanner, prefetch or reload may open a category URL. Only a deliberate
  // button press can perform the corresponding write.
  async function optOut(item?: Category) {
    setPending(true); setError(''); setMessage('');
    try {
      await unsubscribe(item ? {token, category: item.key} : {token, all: true});
      setMessage(item ? `已退订「${item.label}」邮件。` : '已退订全部邮件通知。');
    } catch {
      setError('退订失败，请稍后重试。');
    } finally {
      setPending(false);
    }
  }
  if (preferences === undefined) return <p>正在加载…</p>;
  if (preferences === null) return <p role="alert">退订链接无效或已过期。</p>;
  async function save(patch: PreferencePatch) {
    setPending(true); setError(''); setMessage('');
    try {
      await update({...patch, token});
      setMessage('已更新邮件通知偏好。');
    } catch {
      setError('暂时无法保存，请稍后重试。');
    } finally {
      setPending(false);
    }
  }
  const masterDisabled = !preferences.enabled || preferences.emailDisabled;
  const visibleCategories = categories.filter(item => !('adminOnly' in item && item.adminOnly) || preferences.isAdmin);
  return <div className={surface.surface} data-book-island>
    <h1 className="text-xl font-semibold">邮件通知</h1>
    <p className="mt-2 text-sm">{preferences.commentReplyDeliveryEnabled
      ? '目前仅发送评论回复邮件，其他选项只保存偏好。'
      : '邮件发送已暂停。你仍可修改订阅偏好或退订。'}</p>
    {preferences.emailDisabled && <p className="mt-2 text-sm text-danger" role="alert">该邮箱此前退信或被标记为投诉，邮件通知已暂停。</p>}
    {category && <div className="mt-4">
      <Button size="sm" variant="outline" isDisabled={pending} onPress={() => {void optOut(category);}}>
        确认退订「{category.label}」
      </Button>
    </div>}
    {message && <p className="mt-2 text-sm text-success" role="status">{message}</p>}
    {error && <p className="mt-2 text-sm text-danger" role="alert">{error}</p>}
    <div className="mt-4 flex flex-col gap-4">
      <EmailPreferenceSwitch
        label="启用邮件通知"
        description="关闭后不会发送任何邮件。"
        isSelected={preferences.enabled && !preferences.emailDisabled}
        isDisabled={pending || preferences.emailDisabled}
        onChange={value => {void save({enabled: value});}}
      />
      {visibleCategories.map(item => <EmailPreferenceSwitch
        key={item.key}
        label={item.label}
        isSelected={preferences[item.key]}
        isDisabled={pending || masterDisabled}
        onChange={value => {void save({[item.key]: value} as PreferencePatch);}}
      />)}
    </div>
    <div className="mt-6 flex flex-wrap gap-2">
      <Button size="sm" variant="danger" isDisabled={pending} onPress={() => {void optOut();}}>退订全部</Button>
      {category?.key !== 'commentReply' && <Button size="sm" variant="outline" isDisabled={pending}
        onPress={() => {void optOut(categories[0]);}}>仅退订评论回复</Button>}
    </div>
    <p className="mt-6 text-xs text-muted">返回博客后，可登录并在右侧助手「我的 → 邮件通知」中管理设置。</p>
  </div>;
}

// Client-only. Read once, reject ambiguous links before opening a connection,
// and remove credentials from the current history entry.
function readLink() {
  const query = new URLSearchParams(window.location.search);
  const tokens = query.getAll('token');
  const requested = query.getAll('category');
  const token = tokens[0]?.trim();
  const category = categories.find(item => item.key === requested[0]);
  if (!tokens.length) return {error: '缺少退订令牌。'};
  if (tokens.length !== 1 || !token || token.length > 128 || /[\u0000-\u001f\u007f]/u.test(token) ||
      requested.length > 1 || (requested.length && !category)) {
    return {error: '退订链接无效或已过期。'};
  }
  return {token, category};
}

export default function EmailUnsubscribe() {
  const [link] = useState(readLink);
  useEffect(() => {
    try { history.replaceState(null, '', window.location.pathname); }
    catch { /* Sandboxed browser. The referrer policy still applies. */ }
  }, []);
  if (!link.token) return <p role="alert">{link.error}</p>;
  return <EmailLink token={link.token}>
    <UnsubscribeView token={link.token} category={link.category} />
  </EmailLink>;
}
