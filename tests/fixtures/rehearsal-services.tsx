import {useContext, useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import '../../src/scripts/blog-comments';
import BlogClerkProvider from '../../src/components/auth/BlogClerkProvider';
import AccountButton from '../../src/components/auth/AccountButton';
import Session from '../../src/components/auth/WorkerServices';
import {SocialContext} from '../../src/components/social/worker-social-hooks';
import ConsultationsPanel from '../../src/components/consultations/ConsultationsPanel';
import NotificationsPanel from '../../src/components/chat/NotificationsPanel';
import AdminPanel from '../../src/components/chat/AdminPanel';
import EmailSettingsPanel from '../../src/components/reader/EmailSettingsPanel';
import EmailUnsubscribe from '../../src/components/email/EmailUnsubscribe';
import BookmarkButton from '../../src/components/reader/BookmarkButton';
import ReaderLibrary from '../../src/components/reader/ReaderLibrary';
import ReadingMarkControl from '../../src/components/reader/ReadingMarkControl';
import ReadingMarksPanel from '../../src/components/reader/ReadingMarksPanel';
import TextAnnotationsPanel from '../../src/components/reader/TextAnnotationsPanel';
import ReaderAnnotations from '../../src/components/reader/ReaderAnnotations';
import {mountSelectionTools} from '../../src/scripts/selection-tools.mjs';

const widget=document.querySelector('[data-blog-chat-widget]');
const pathname=location.pathname;
mountSelectionTools({widget,signal:new AbortController().signal,
  onAction:detail=>document.dispatchEvent(new CustomEvent('blog:text-annotation',{detail}))});

function Reader() {
  const [title, setTitle]=useState(null);
  useEffect(()=>{window.showReader=setTitle;},[]);
  return title && <>
    <BookmarkButton pathname={pathname} title={title} tooltipContainer={null}/>
    <ReaderLibrary />
    <ReadingMarkControl pathname={pathname} title={title} container={null}/>
    <ReadingMarksPanel />
    <ReaderAnnotations launcher={widget}/>
    <TextAnnotationsPanel pathname={pathname}/>
  </>;
}
function Panels({view,threadId}) {
  const {session}=useContext(SocialContext);
  useEffect(()=>{window.fixture=session;},[session]);
  if(view==='reader') return <Reader/>;
  if(view==='admin') return <AdminPanel/>;
  if(view==='consult') return <ConsultationsPanel initialThreadId={threadId}/>;
  if(view==='email') return <EmailSettingsPanel/>;
  if(view==='inbox') return <NotificationsPanel onOpenConsultation={id=>window.openPanel('consult',id)}/>;
  return <AccountButton/>;
}

const root=createRoot(document.getElementById('app'));
window.openPanel=(view,threadId)=>root.render(<BlogClerkProvider><Session><Panels view={view} threadId={threadId}/></Session></BlogClerkProvider>);
if(location.pathname==='/email/unsubscribe/') root.render(<EmailUnsubscribe/>);
else window.openPanel('account');
