import {createPortal} from 'react-dom';
import {useEffect} from 'react';
import {useAuth} from '@clerk/react';
import {api, socialConfigured, useSocialAuth, useQuery} from '../social/social-hooks';
import {LauncherSession} from '../social/social-session';
import {formatUnreadCount, unreadLauncherLabel} from './unread-count';

function UnreadBadge({launcher}: {launcher: HTMLElement}) {
  const {isAuthenticated} = useSocialAuth();
  const count = useQuery(api.notifications.unreadCount, isAuthenticated ? {} : 'skip');
  useEffect(() => {
    launcher.setAttribute('aria-label', unreadLauncherLabel(count));
    const tooltip = launcher.querySelector('.blog-chat-widget__tooltip');
    if (tooltip) tooltip.textContent = count ? `博客助手（${formatUnreadCount(count)} 条未读）` : '博客助手';
    return () => {
      launcher.setAttribute('aria-label', unreadLauncherLabel(undefined));
      if (tooltip) tooltip.textContent = '博客助手';
    };
  }, [launcher, count]);
  if (!count) return null;
  return createPortal(
    <span className="blog-chat-widget__unread" data-notification-unread="launcher" aria-hidden="true">{formatUnreadCount(count)}</span>,
    launcher,
  );
}

export default function LauncherUnread({launcher}: {launcher: HTMLElement}) {
  const {isLoaded, isSignedIn, userId, sessionId} = useAuth();
  if (!socialConfigured() || !isLoaded || !isSignedIn) return null;
  return <LauncherSession key={`${userId}:${sessionId ?? ''}`}><UnreadBadge launcher={launcher} /></LauncherSession>;
}
