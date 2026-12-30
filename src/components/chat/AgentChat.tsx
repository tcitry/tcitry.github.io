import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {api, ChatError, normalizeAskText, useMutation, usePaginatedQuery, useQuery, useUIMessages, type Id, type UIMessage} from './chat-hooks';
import {ClockArrowRotateLeft, Ellipsis, Plus, Xmark} from '@gravity-ui/icons';
import {AlertDialog, Button, Dropdown, ListBox, Popover, Tooltip} from '@heroui/react';
import {ChatConversation} from '@heroui-pro/react/chat-conversation';
import {ChatLoader} from '@heroui-pro/react/chat-loader';
import {ChatMessage} from '@heroui-pro/react/chat-message';
import {ChatMessageActions} from '@heroui-pro/react/chat-message-actions';
import {Markdown} from '@heroui-pro/react/markdown';
import {PromptInput} from '@heroui-pro/react/prompt-input';
import {PromptSuggestion} from '@heroui-pro/react/prompt-suggestion';
import {deriveFollowUpSuggestions} from '../../lib/chat-follow-ups';
import {armCopySuccess, formatAnswerFinishedAt, releaseCopySuccess, type CopyTimer} from './answer-finished-at';
import {CitationSourcesFooter, injectCitationLinks, type ChatCitationSource, useCitationMarkdownComponents} from './citations';
import surface from '../demos/DemoSurface.module.css';
import '../../styles/chat.css';
import './agent-chat.css';

type RenderMessage = Pick<UIMessage, 'id' | 'key' | 'role' | 'parts' | 'text' | 'order' | 'stepOrder' | 'status' | '_creationTime'>;
export type ChatPromptRequest = {id: string; text: string; kind?: 'prompt' | 'quote'};
const suggestions = ['Convex 适合哪些应用场景？', '如何用 Git 管理代码提交？', 'Durable Objects 如何保存状态？'];

function ConversationShell({children, busy}: {children: ReactNode; busy?: boolean}) {
  return <ChatConversation className="blog-chat__conversation" role="region" aria-label="AI 对话记录" aria-busy={busy || undefined} tabIndex={0}>
    <ChatConversation.Content className="blog-chat__messages">{children}</ChatConversation.Content>
    <ChatConversation.ScrollButton aria-label="回到最新回答" tooltip={false} />
  </ChatConversation>;
}

function PendingConversation({label}: {label: string}) {
  return <ChatLoader.Dots className="blog-chat__pending" label={label} />;
}

function Welcome({onSuggestion, isDisabled}: {onSuggestion: (prompt: string) => void; isDisabled: boolean}) {
  return <PromptSuggestion className="blog-chat__welcome agent-chat__welcome">
    <PromptSuggestion.Header>
      <PromptSuggestion.Title>从一个问题开始</PromptSuggestion.Title>
      <PromptSuggestion.Description>查找公开文章、梳理要点。选一个问题，修改后发送。</PromptSuggestion.Description>
    </PromptSuggestion.Header>
    <PromptSuggestion.Items className="blog-chat__suggestions">
      {suggestions.map(prompt => <PromptSuggestion.Item key={prompt} isDisabled={isDisabled} onPress={() => onSuggestion(prompt)}>{prompt}</PromptSuggestion.Item>)}
    </PromptSuggestion.Items>
  </PromptSuggestion>;
}

function errorMessage(error: unknown) {
  if (error instanceof ChatError && error.data && typeof error.data === 'object' && 'message' in error.data && typeof error.data.message === 'string') return error.data.message;
  return '暂时无法完成操作，请稍后重试。';
}

function Answer({message, sources, finishedAt, busy}: {message: RenderMessage; sources: ChatCitationSource[]; finishedAt: number | null; busy: boolean}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<CopyTimer>({current: null});
  const text = message.parts.filter(part => part.type === 'text').map(part => part.text).join('');
  const answer = useMemo(() => injectCitationLinks(text, sources), [text, sources]);
  const components = useCitationMarkdownComponents(sources);
  const finishedLabel = text && message.status !== 'streaming' && message.status !== 'pending' && finishedAt !== null
    ? formatAnswerFinishedAt(finishedAt)
    : null;
  useEffect(() => () => {
    const timer = copyTimer.current;
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    if (busy || message.status === 'streaming' || message.status === 'pending') releaseCopySuccess(setCopied, copyTimer.current, window.clearTimeout);
  }, [busy, message.status]);
  return <ChatMessage.Assistant className="blog-chat__assistant" data-message-state={message.status}>
    <ChatMessage.Body className="blog-chat__body">
      {text && <ChatMessage.Content><Markdown id={message.key} components={components} className="blog-chat__answer">{answer}</Markdown></ChatMessage.Content>}
      <CitationSourcesFooter sources={sources} />
      {text && message.status !== 'streaming' && message.status !== 'pending' && <ChatMessageActions className="blog-chat__actions">
        <ChatMessageActions.Copy isCopied={copied} aria-label={copied ? '回答和出处已复制' : '复制回答和出处'} tooltip={false} onPress={async () => {
          try {
            await navigator.clipboard.writeText(`${text}\n\n${sources.map(source => `[${source.id}] ${source.title} ${source.url}`).join('\n')}`);
            armCopySuccess(setCopied, copyTimer.current, window.setTimeout, window.clearTimeout);
            setCopyFailed(false);
          } catch {
            releaseCopySuccess(setCopied, copyTimer.current, window.clearTimeout);
            setCopyFailed(true);
          }
        }} />
        {finishedLabel && finishedAt !== null && <time className="blog-chat__finished" dateTime={new Date(finishedAt).toISOString()} title={`回答完成于 ${finishedLabel}`}>
          <span className="blog-chat__sr-only">回答完成于 </span>{finishedLabel}
        </time>}
      </ChatMessageActions>}
      {copyFailed && <p role="status" className="blog-chat__notice">浏览器未允许复制，可以选中回答文字复制。</p>}
    </ChatMessage.Body>
  </ChatMessage.Assistant>;
}

function FollowUps({prompts, isDisabled, onFollowUp}: {prompts: string[]; isDisabled: boolean; onFollowUp: (prompt: string) => void}) {
  if (prompts.length < 2) return null;
  return <div className="agent-chat__follow-ups-wrap" role="region" aria-label="继续追问建议">
    <PromptSuggestion className="agent-chat__follow-ups">
      <PromptSuggestion.Header>
        <PromptSuggestion.Title>继续追问</PromptSuggestion.Title>
        <PromptSuggestion.Description>选一个问题，修改后发送。</PromptSuggestion.Description>
      </PromptSuggestion.Header>
      <PromptSuggestion.Items className="blog-chat__suggestions">
        {prompts.map(prompt => <PromptSuggestion.Item key={prompt} isDisabled={isDisabled} onPress={() => onFollowUp(prompt)}>{prompt}</PromptSuggestion.Item>)}
      </PromptSuggestion.Items>
    </PromptSuggestion>
  </div>;
}

export function runLoaderLabel(run: {phase?: 'thinking' | 'searching' | 'writing' | null; sources: unknown[]} | undefined) {
  if (run?.phase === 'thinking') return '正在思考';
  if (run?.phase === 'writing') return '正在整理回答';
  if (run?.phase === 'searching') return '正在检索文章';
  return run?.sources.length ? '正在整理回答' : '正在检索文章';
}

function Turn({conversationId, order, messages, isLatest, busy, onFollowUp, onRegenerate, suggestionsDisabled}: {
  conversationId: Id<'assistantConversations'>; order: number; messages: RenderMessage[];
  isLatest: boolean; busy: boolean; onFollowUp: (prompt: string) => void;
  onRegenerate: (prompt: string, quote?: string) => void; suggestionsDisabled: boolean;
}) {
  // Each loaded turn has one bounded indexed subscription; pagination never loses
  // older citations by limiting a separate run list to the latest N generations.
  const run = useQuery(api.assistant.getRunStates, {conversationId, orders: [order]})?.[0];
  const pending = run?.status === 'queued' || run?.status === 'running';
  const userPrompt = messages.find(message => message.role === 'user')?.text ?? '';
  const assistant = messages.find(message => message.role === 'assistant');
  const answerText = assistant?.parts.filter(part => part.type === 'text').map(part => part.text).join('') ?? '';
  const hasAnswer = Boolean(answerText);
  const completed = run?.status === 'completed' && assistant?.status !== 'streaming' && assistant?.status !== 'pending';
  const finishedAt = run && (run.status === 'completed' || run.status === 'failed' || run.status === 'canceled') ? run.completedAt ?? null : null;
  const followUps = completed && isLatest && !busy
    ? deriveFollowUpSuggestions(userPrompt, answerText, run?.sources ?? [])
    : [];
  return <div className="agent-chat__turn">
    {messages.map(message => message.role === 'user'
      ? <div key={message.key} className="agent-chat__user-stack">
          {run?.quote && <blockquote className="agent-chat__sent-quote" data-sent-quote>{run.quote}</blockquote>}
          <ChatMessage.User className="blog-chat__user"><ChatMessage.Bubble><ChatMessage.Content>{message.text}</ChatMessage.Content></ChatMessage.Bubble></ChatMessage.User>
        </div>
      : message.role === 'assistant' ? <Answer key={message.key} message={message} sources={run?.sources ?? []} finishedAt={finishedAt} busy={busy} /> : null)}
    {pending && !hasAnswer && userPrompt && <ChatLoader.Dots className="blog-chat__pending" label={runLoaderLabel(run)} />}
    {run?.status === 'canceled' && <p className="blog-chat__notice">已停止生成。{hasAnswer ? '当前回答可能不完整。' : ''}</p>}
    {run?.status === 'failed' && <>
      <p role="alert" className="blog-chat__error">{run.error || '回答未完成，请重新提问。'}</p>
      {!busy && userPrompt && <div className="agent-chat__turn-actions">
        <ChatMessageActions className="blog-chat__actions">
          <ChatMessageActions.Regenerate size="sm" variant="ghost" aria-label="重新生成" tooltip={false}
            isDisabled={suggestionsDisabled} onPress={() => onRegenerate(userPrompt, run?.quote || undefined)} />
        </ChatMessageActions>
      </div>}
    </>}
    {followUps.length > 0 && <FollowUps prompts={followUps} isDisabled={suggestionsDisabled} onFollowUp={onFollowUp} />}
  </div>;
}

function Transcript({conversationId, threadId, expectEmpty, onHasMessages, onSuggestion, onRegenerate, busy, suggestionsDisabled}: {
  conversationId: Id<'assistantConversations'>; threadId: string; expectEmpty?: boolean;
  onHasMessages: (value: boolean) => void; onSuggestion: (prompt: string) => void; onRegenerate: (prompt: string, quote?: string) => void;
  busy: boolean; suggestionsDisabled: boolean;
}) {
  const messages = useUIMessages(api.assistant.listThreadMessages, {threadId, conversationId}, {initialNumItems: 20, stream: true});
  const turns = useMemo(() => {
    const groups = new Map<number, RenderMessage[]>();
    for (const message of messages.results) groups.set(message.order, [...(groups.get(message.order) ?? []), message]);
    return [...groups].sort(([a], [b]) => a - b).map(([order, items]) => ({order, messages: items.sort((a, b) => a.stepOrder - b.stepOrder)}));
  }, [messages.results]);
  const hasMessages = turns.length > 0;
  useEffect(() => { onHasMessages(hasMessages); }, [hasMessages, onHasMessages]);
  const loadingFirstPage = messages.status === 'LoadingFirstPage';
  return <ConversationShell busy={loadingFirstPage && !expectEmpty}>
    {loadingFirstPage
      ? (expectEmpty
        ? <Welcome onSuggestion={onSuggestion} isDisabled={suggestionsDisabled} />
        : <PendingConversation label="正在加载对话" />)
      : <>
        {messages.status === 'CanLoadMore' && <Button variant="ghost" size="sm" onPress={() => messages.loadMore(20)}>查看更早的消息</Button>}
        {messages.status === 'LoadingMore' && <PendingConversation label="正在加载更早的消息" />}
        {!turns.length && <Welcome onSuggestion={onSuggestion} isDisabled={suggestionsDisabled} />}
        {turns.map((turn, index) => <Turn key={turn.order} conversationId={conversationId} {...turn}
          isLatest={index === turns.length - 1} busy={busy} onFollowUp={onSuggestion} onRegenerate={onRegenerate}
          suggestionsDisabled={suggestionsDisabled} />)}
      </>}
  </ConversationShell>;
}

export default function AgentChat({onReady, requestedPrompt, onPromptConsumed}: {
  onReady?: () => void; requestedPrompt?: ChatPromptRequest; onPromptConsumed?: (id: string) => void;
}) {
  const conversations = usePaginatedQuery(api.assistant.listConversations, {}, {initialNumItems: 20});
  const create = useMutation(api.assistant.createConversation);
  const send = useMutation(api.assistant.sendMessage);
  const cancel = useMutation(api.assistant.cancel);
  const remove = useMutation(api.assistant.deleteConversation);
  const [selected, setSelected] = useState<Id<'assistantConversations'> | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const [value, setValue] = useState('');
  const [quote, setQuote] = useState('');
  const [hasMessages, setHasMessages] = useState(false);
  const [pendingPrompt, setPendingPrompt] = useState<ChatPromptRequest | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const locked = useRef(false);
  const awaitingConversation = useRef<Id<'assistantConversations'> | null>(null);
  const retry = useRef<{conversationId: Id<'assistantConversations'>; prompt: string; quote: string; requestId: string} | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const receivedPrompts = useRef(new Set<string>());
  const currentId = selected ?? conversations.results[0]?.id ?? null;
  const conversation = useQuery(api.assistant.getConversation, currentId ? {conversationId: currentId} : 'skip');
  const busy = Boolean(conversation?.activeRun);
  useEffect(() => { onReady?.(); }, [onReady]);
  useEffect(() => {
    if (conversation === null) {
      setSelected(conversations.results.find(item => item.id !== currentId)?.id ?? null);
      setHasMessages(false); setValue(''); setQuote(''); retry.current = null;
    } else if (!deleting && !selected && conversations.results[0]) setSelected(conversations.results[0].id);
  }, [selected, conversations.results, deleting, conversation, currentId]);
  useEffect(() => {
    if (conversation && awaitingConversation.current === currentId) awaitingConversation.current = null;
  }, [conversation, currentId]);
  useEffect(() => {
    if (!requestedPrompt || submitting || locked.current || receivedPrompts.current.has(requestedPrompt.id)) return;
    receivedPrompts.current.add(requestedPrompt.id);
    const prompt = normalizeAskText(requestedPrompt.text);
    const kind = requestedPrompt.kind === 'quote' ? 'quote' : 'prompt';
    if (!prompt) {
      setError(kind === 'quote' ? '引用须为 1–2000 字的有效文本，请重新选择。' : '搜索问题须为 1–2000 字的有效文本，请调整后重试。');
      onPromptConsumed?.(requestedPrompt.id);
      return;
    }
    if (kind === 'quote') {
      setQuote(prompt); setError('');
      onPromptConsumed?.(requestedPrompt.id);
      input.current?.focus({preventScroll: true});
      return;
    }
    if (value.trim() && value.trim() !== prompt) {
      setPendingPrompt({...requestedPrompt, text: prompt, kind: 'prompt'});
    } else {
      setQuote(''); setValue(prompt); setPendingPrompt(null); setError('');
      onPromptConsumed?.(requestedPrompt.id);
    }
    input.current?.focus({preventScroll: true});
  }, [requestedPrompt, onPromptConsumed, submitting, value]);

  function chooseSuggestion(prompt: string) {
    if (value.trim() || submitting || busy) return;
    setValue(prompt); setError(''); input.current?.focus({preventScroll: true});
  }

  function consumePendingPrompt(replace: boolean) {
    if (!pendingPrompt || locked.current) return;
    if (replace) { setQuote(''); setValue(pendingPrompt.text); setError(''); }
    onPromptConsumed?.(pendingPrompt.id); setPendingPrompt(null);
    input.current?.focus({preventScroll: true});
  }

  async function newConversation() {
    if (locked.current) return;
    locked.current = true; setSubmitting(true); setError('');
    try {
      const id = await create();
      awaitingConversation.current = id;
      setSelected(id); setHasMessages(false); setHistoryOpen(false); setValue(''); setQuote(''); retry.current = null;
    }
    catch (failure) { setError(errorMessage(failure)); }
    finally { locked.current = false; setSubmitting(false); }
  }

  function selectConversation(key: string | number) {
    const item = conversations.results.find(conversation => conversation.id === key);
    if (!item) return;
    setSelected(item.id); setHasMessages(false); setHistoryOpen(false); setValue(''); setQuote(''); setError(''); retry.current = null;
  }

  async function submit(overridePrompt?: string, sentQuote?: string) {
    const fromComposer = sentQuote === undefined;
    const prompt = (overridePrompt ?? value).trim();
    const attached = (fromComposer ? quote : sentQuote).trim();
    if (locked.current || busy || prompt.length > 2000 || attached.length > 2000 || (!prompt && !attached)) return;
    if ((prompt && !normalizeAskText(prompt)) || (attached && !normalizeAskText(attached))) {
      setError('问题须为 1–2000 字的有效文本。');
      return;
    }
    locked.current = true; setSubmitting(true); setError('');
    try {
      const conversationId = currentId ?? await create();
      setSelected(conversationId);
      const same = retry.current?.conversationId === conversationId && retry.current.prompt === prompt && retry.current.quote === attached;
      const request = same && retry.current ? retry.current : {conversationId, prompt, quote: attached, requestId: crypto.randomUUID()};
      retry.current = request;
      await send({conversationId, prompt, requestId: request.requestId, ...(attached ? {quote: attached} : {})});
      retry.current = null; setValue(''); if (fromComposer) setQuote(''); setAnnouncement('问题已保存。');
    } catch (failure) { setError(errorMessage(failure)); }
    finally { locked.current = false; setSubmitting(false); }
  }

  function regenerate(prompt: string, attachedQuote?: string) {
    if (locked.current || busy || submitting || !prompt.trim()) return;
    const nextQuote = attachedQuote?.trim() ?? '';
    retry.current = currentId ? {conversationId: currentId, prompt: prompt.trim(), quote: nextQuote, requestId: crypto.randomUUID()} : null;
    void submit(prompt, nextQuote);
  }

  async function stop() {
    if (!currentId) return;
    try { await cancel({conversationId: currentId}); setAnnouncement('已停止生成。'); }
    catch (failure) { setError(errorMessage(failure)); }
  }

  function nextConversationAfterDelete(deletedId: Id<'assistantConversations'>) {
    const remaining = conversations.results.filter(item => item.id !== deletedId);
    if (!remaining.length) return null;
    const index = conversations.results.findIndex(item => item.id === deletedId);
    return remaining[Math.min(index, remaining.length - 1)]?.id ?? remaining[0]?.id ?? null;
  }

  async function deleteCurrentConversation() {
    if (!currentId || locked.current || deleting) return;
    locked.current = true; setDeleting(true); setError('');
    const deletedId = currentId;
    const nextId = nextConversationAfterDelete(deletedId);
    setSelected(nextId);
    setHasMessages(false); setHistoryOpen(false); setMenuOpen(false); setDeleteConfirmOpen(false);
    setValue(''); setQuote(''); retry.current = null;
    try {
      await remove({conversationId: deletedId});
      setAnnouncement('对话已删除。');
    } catch (failure) {
      setSelected(deletedId);
      setError(errorMessage(failure));
    } finally { locked.current = false; setDeleting(false); }
  }

  return <section ref={setPortalContainer} className={`${surface.surface} blog-chat agent-chat not-prose`} aria-label="与 AI 博客助手对话" data-sentry-mask data-pagefind-ignore>
    <div className="blog-chat__header">
      <h2 className="blog-chat__identity agent-chat__title" title={conversation?.title}>{conversation?.title ?? 'AI 博客助手'}</h2>
      <div className="agent-chat__header-actions">
        <Dropdown isOpen={menuOpen} onOpenChange={open => { if (!currentId || deleting) return; setMenuOpen(open); }}>
          <Tooltip isDisabled={menuOpen || !currentId}>
            <Button variant="ghost" size="sm" isIconOnly className="agent-chat__menu" aria-label="对话操作"
              isDisabled={!currentId || deleting}>
              <Ellipsis width={18} height={18} aria-hidden="true" />
            </Button>
            <Tooltip.Content className="blog-chat__tooltip" placement="bottom end" offset={6} UNSTABLE_portalContainer={portalContainer ?? undefined}>对话操作</Tooltip.Content>
          </Tooltip>
          <Dropdown.Popover placement="bottom end" offset={8} containerPadding={12} UNSTABLE_portalContainer={portalContainer ?? undefined} className={`${surface.surface} agent-chat__menu-popover`} data-agent-chat-menu-popover data-sentry-mask>
            <Dropdown.Menu aria-label="对话操作" onAction={key => {
              if (key === 'delete') { setMenuOpen(false); setDeleteConfirmOpen(true); }
            }}>
              <Dropdown.Item key="delete" id="delete" textValue="删除对话" variant="danger">删除对话</Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
        <AlertDialog.Backdrop className={surface.surface} isOpen={deleteConfirmOpen} onOpenChange={open => { if (!deleting) setDeleteConfirmOpen(open); }} UNSTABLE_portalContainer={portalContainer ?? undefined}>
          <AlertDialog.Container placement="center">
            <AlertDialog.Dialog className="agent-chat__delete-dialog" aria-label="删除对话">
              <AlertDialog.CloseTrigger aria-label="取消" />
              <AlertDialog.Header>
                <AlertDialog.Icon status="danger" />
                <AlertDialog.Heading>删除这条对话？</AlertDialog.Heading>
              </AlertDialog.Header>
              <AlertDialog.Body>
                <p>将永久删除「{conversation?.title ?? '当前对话'}」及其全部消息，此操作无法撤销。</p>
              </AlertDialog.Body>
              <AlertDialog.Footer>
                <Button variant="tertiary" onPress={() => setDeleteConfirmOpen(false)} isDisabled={deleting}>取消</Button>
                <Button variant="danger" isPending={deleting} onPress={() => { void deleteCurrentConversation(); }}>删除对话</Button>
              </AlertDialog.Footer>
            </AlertDialog.Dialog>
          </AlertDialog.Container>
        </AlertDialog.Backdrop>
        <Popover isOpen={historyOpen} onOpenChange={setHistoryOpen}>
          <Tooltip delay={400}>
            <Button variant="ghost" size="sm" isIconOnly className="agent-chat__history-trigger" aria-label="历史对话">
              <ClockArrowRotateLeft width={18} height={18} aria-hidden="true" />
            </Button>
            <Tooltip.Content className="blog-chat__tooltip" placement="bottom end" offset={6} UNSTABLE_portalContainer={portalContainer ?? undefined}>历史对话</Tooltip.Content>
          </Tooltip>
          <Popover.Content placement="bottom end" offset={8} containerPadding={12} UNSTABLE_portalContainer={portalContainer ?? undefined} className={`${surface.surface} agent-chat__history-popover`} data-agent-history-popover data-sentry-mask>
            <Popover.Dialog className="agent-chat__history" aria-label="已保存的 AI 对话">
              <Popover.Heading className="agent-chat__history-heading">历史对话</Popover.Heading>
              {conversations.status === 'LoadingFirstPage' && <PendingConversation label="正在加载对话列表" />}
              {!conversations.results.length && conversations.status !== 'LoadingFirstPage' && <p className="agent-chat__history-empty">还没有保存的对话。</p>}
              {conversations.results.length > 0 && <ListBox aria-label="选择 AI 对话" className="agent-chat__history-list" selectionMode="single" selectedKeys={currentId ? [currentId] : []} shouldSelectOnPressUp escapeKeyBehavior="none" autoFocus onSelectionChange={keys => {
                if (keys === 'all') return;
                const key = keys.values().next().value ?? currentId;
                if (key !== null && key !== undefined) selectConversation(key);
              }}>
                {conversations.results.map(item => <ListBox.Item key={item.id} id={item.id} textValue={item.title} className="agent-chat__history-item">
                  <span className="agent-chat__history-title" title={item.title}>{item.title}</span>
                  <ListBox.ItemIndicator />
                </ListBox.Item>)}
              </ListBox>}
              {conversations.status === 'CanLoadMore' && <Button variant="ghost" size="sm" className="agent-chat__history-more" onPress={() => conversations.loadMore(20)}>更多对话</Button>}
              {conversations.status === 'LoadingMore' && <PendingConversation label="正在加载更多对话" />}
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
        <Tooltip delay={400}>
          <Button variant="ghost" size="sm" isIconOnly className="agent-chat__new" aria-label="新对话" onPress={newConversation} isDisabled={submitting}><Plus width={18} height={18} aria-hidden="true" /></Button>
          <Tooltip.Content className="blog-chat__tooltip" placement="bottom end" offset={6} UNSTABLE_portalContainer={portalContainer ?? undefined}>新对话</Tooltip.Content>
        </Tooltip>
      </div>
    </div>
    {conversation && currentId
      ? <Transcript key={conversation.threadId} conversationId={currentId} threadId={conversation.threadId}
          expectEmpty={awaitingConversation.current === currentId}
          onHasMessages={setHasMessages} onSuggestion={chooseSuggestion} onRegenerate={regenerate} busy={busy}
          suggestionsDisabled={submitting || busy || Boolean(value.trim())} />
      : currentId && awaitingConversation.current === currentId
        ? <ConversationShell><Welcome onSuggestion={chooseSuggestion} isDisabled={submitting || Boolean(value.trim())} /></ConversationShell>
        : currentId
          ? <ConversationShell busy><PendingConversation label="正在加载对话" /></ConversationShell>
          : conversations.status === 'LoadingFirstPage'
            ? <ConversationShell busy><PendingConversation label="正在加载对话" /></ConversationShell>
            : <ConversationShell><Welcome onSuggestion={chooseSuggestion} isDisabled={submitting || Boolean(value.trim())} /></ConversationShell>}
    <div className="blog-chat__composer">
      <div className="blog-chat__sr-only" role="status" aria-live="polite">{announcement}</div>
      {pendingPrompt && <div className="agent-chat__prompt-request" role="group" aria-label="待使用的搜索问题">
        <p role="status">已有未发送内容，是否换成搜索问题？</p>
        <p className="agent-chat__requested-text">{pendingPrompt.text}</p>
        <div className="agent-chat__prompt-actions">
          <Button variant="secondary" size="sm" isDisabled={submitting} onPress={() => consumePendingPrompt(true)}>使用搜索问题</Button>
          <Button variant="ghost" size="sm" isDisabled={submitting} onPress={() => consumePendingPrompt(false)}>保留草稿</Button>
        </div>
      </div>}
      {error && <p role="alert" className="blog-chat__error">{error}</p>}
      <PromptInput value={value} onValueChange={setValue} status={busy ? 'streaming' : submitting ? 'submitted' : 'ready'} onSubmit={() => { void submit(); }} onStop={stop} isDisabled={submitting} maxHeight={160}>
        <PromptInput.Shell><PromptInput.Content>
          {quote && <PromptInput.Attachments className="agent-chat__quote-slot">
            <div className="agent-chat__quote" role="group" aria-label="选中的原文" data-quote-attachment>
              <div className="agent-chat__quote-body">
                <span className="agent-chat__quote-label">引用</span>
                <blockquote className="agent-chat__quote-text">{quote}</blockquote>
              </div>
              <Button type="button" variant="ghost" size="sm" isIconOnly className="agent-chat__quote-remove" aria-label="移除引用" isDisabled={submitting} onPress={() => { setQuote(''); input.current?.focus({preventScroll: true}); }}>
                <Xmark width={14} height={14} aria-hidden="true" />
              </Button>
            </div>
          </PromptInput.Attachments>}
          <PromptInput.TextArea ref={input} aria-label="向 AI 博客助手提问" placeholder={quote ? '围绕这段原文提问…' : hasMessages ? '继续追问，或提出新问题…' : '向 AI 博客助手提问…'} maxLength={2000} />
        </PromptInput.Content>
          <PromptInput.Toolbar><PromptInput.ToolbarStart><span className="blog-chat__input-help">{value.length ? `${value.length} / 2000` : quote ? '引用会随问题一起发送' : busy ? '正在生成，可离开后回来查看' : hasMessages ? '围绕当前对话继续追问' : '检索公开博客文章'}</span></PromptInput.ToolbarStart>
            <PromptInput.ToolbarEnd><PromptInput.Send aria-label={busy ? '停止生成' : '发送问题'} isDisabled={submitting || (!busy && !value.trim() && !quote)} /></PromptInput.ToolbarEnd>
          </PromptInput.Toolbar>
        </PromptInput.Shell>
        <PromptInput.Footer>AI 回答请以原文为准 · 对话已登录保存 · 真人咨询请使用「咨询」</PromptInput.Footer>
      </PromptInput>
    </div>
  </section>;
}
