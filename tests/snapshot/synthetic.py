"""Generate Convex-shaped exports from constants only. Do not accept user rows."""
import base64
import hashlib
import io
import json
import zipfile


def lines(items):
    return ''.join(json.dumps(item, ensure_ascii=False) + '\n' for item in items)


def snapshot_bytes(declared, final=False):
    result = io.BytesIO()
    base = dict(_creationTime=1700000000123.875, updatedAt=123, owner='https://issuer.invalid|user_a',
                title='Example', pathname='/fixture/')
    common = dict(_id='same', **base)
    comment = dict(_id='reply', _creationTime=13.25, owner='https://issuer.invalid|user_a', pathname='/fixture/',
                   createdAt=13, authorName='Test author', body='Synthetic', likeCount=0)
    if final:
        comment.update(deletedAt=17, body='', authorName='')
    # Distinct namespaces reuse an ID. The private note changes with no updatedAt change.
    child = dict(_id='child', _creationTime=14.25, owner='https://issuer.invalid|user_a', pathname='/fixture/',
                 createdAt=14, authorName='Other', body='Pinned', parentId='reply', imageIds=['photo'])
    gif = base64.b64decode('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==')
    records = {
        ('root', 'bookmarks'): [dict(common, _id='new')] if final else [common],
        ('root', 'readingMarks'): [dict(common, status='studied')],
        ('root', 'readingProgress'): [dict(common, progress=0.375)],
        ('root', 'textAnnotations'): [
            dict(common, _id=kind, type=kind, quote='中文选区\n跨段', prefix='前', suffix='后',
                 createdAt=120, **({'note': '旧笔记'} if kind == 'note' else {}))
            for kind in ('highlight', 'note', 'underline')
        ],
        ('root', 'privateNotes'): [dict(common, note=('重' * 50000) + ('乙' if final else '甲'))],
        ('root', 'comments'): [child, comment],
        ('root', 'commentImages'): [dict(_id='photo', _creationTime=14.5, owner='https://issuer.invalid|user_a',
            storageId='file', size=len(gif), contentType='image/gif', purpose='comment',
            commentId='child', createdAt=14)],
        ('rateLimiter', 'rateLimits'): [dict(_id='same', _creationTime=12.125, value=0.75,
                                             name='readerWrites', key='https://issuer.invalid|user_a', ts=123, shard=0)],
    }
    # The small archive unit tests intentionally declare a reduced schema.
    # Exercise every attachment path in the complete rehearsal.
    full = 'consultationMessages' in declared['root'] and 'files' in declared['agent']
    root_blobs = {'file': gif}
    if full:
        owner = base['owner']
        author = 'https://issuer.invalid|user_author'
        records['root', 'emailPreferences'] = [
            dict(_id='preferences', _creationTime=12.25, owner=owner, enabled=True, commentReply=not final,
                 likes=True, newComment=False, newsletter=False, unsubscribeToken='legacy-synthetic',
                 cachedEmail='example@example.invalid', emailDisabledAt=0, updatedAt=13, resendContactId='legacy')]
        records['root', 'emailSendLog'] = [
            dict(_id='queued', _creationTime=14.75, notificationId='reply-note', recipient='github:user:123',
                 email='example@example.invalid', status='queued', providerMessageId='example-queued',
                 idempotencyKey='reply:old', createdAt=14),
            dict(_id='suppressed', _creationTime=15, recipient='', email='old@example.invalid', status='failed',
                 reason='email.bounced', resendId='legacy', createdAt=15)]
        records['root', 'emailThreadThrottle'] = [
            dict(_id='throttle', _creationTime=14.5, recipient=owner, threadKey='/fixture/#reply', lastSentAt=14)]
        comment.update(owner='github:user:123', importSource='giscus', externalId='4321',
                       sourceDiscussionNumber=10, githubUserId=123)
        child['likeCount'] = 1
        records['root', 'commentStats'] = [dict(_id='totals', _creationTime=13.5, pathname='/fixture/',
                                                commentCount=1 if final else 2, likeCount=1)]
        records['root', 'articleLikes'] = [dict(_id='heart', _creationTime=14.5, owner='github:user:123',
                                                importSource='giscus', pathname='/fixture/')]
        records['root', 'commentLikes'] = [dict(_id='vote', _creationTime=14.75, owner=author, commentId='child')]
        child['imageIds'] = ['second', 'photo']
        records['root', 'consultationThreads'] = [
            dict(_id='thread', _creationTime=15.125, owner=owner, title='Test', status='closed',
                 createdAt=15, updatedAt=18, requestId='thread-request-0001')]
        records['root', 'consultationMessages'] = [
            dict(_id='message', _creationTime=16.25, threadId='thread', senderIdentity=owner,
                 sender='member', content='Test', imageIds=['msg-z', 'msg-a'], createdAt=16,
                 requestId='thread-request-0001'),
            dict(_id='answer', _creationTime=17.5, threadId='thread', senderIdentity=author,
                 sender='author', content='Answer', createdAt=17, requestId='answer-request-0001')]
        records['root', 'notifications'] = [
            dict(_id='reply-note', _creationTime=14.5, recipient='github:user:123', kind='comment_reply',
                 commentId='child', createdAt=14),
            dict(_id='post-note', _creationTime=13.5, recipient=author, kind='new_comment',
                 commentId='reply', createdAt=13),
            dict(_id='message-note', _creationTime=16.5, recipient=author, kind='consultation_message',
                 threadId='thread', messageId='message', createdAt=16, readAt=17),
            dict(_id='answer-note', _creationTime=17.75, recipient=owner, kind='consultation_reply',
                 threadId='thread', messageId='answer', createdAt=17)]
        for image_id in ['second', 'msg-a', 'msg-z', 'unbound']:
            root_blobs[image_id] = gif
            consultation = image_id.startswith('msg-')
            refs = dict(threadId='thread', messageId='message') if consultation else (
                dict(commentId='child') if image_id == 'second' else {})
            records['root', 'commentImages'].append(
                dict(_id=image_id, _creationTime=13.75, owner=owner, storageId=image_id, size=len(gif),
                     contentType='image/gif', purpose='consultation' if consultation else 'comment',
                     createdAt=13, **refs))
        root_blobs['agent-raw'] = b'component file'
        records['agent', 'files'] = [
            dict(_id='component-' + key, _creationTime=13.75, storageId=key, refcount=0,
                 hash=hashlib.sha256(root_blobs[key]).hexdigest(), lastTouchedAt=14)
            for key in ['agent-raw', 'file']]
    with zipfile.ZipFile(result, 'w', zipfile.ZIP_DEFLATED) as z:
        def put(name, body):
            # Stable timestamps make it possible to replay an identical package.
            z.writestr(zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0)), body,
                       compress_type=zipfile.ZIP_DEFLATED)

        put('README.md', 'Isolated synthetic snapshot\n')
        for group, tables in declared.items():
            prefix = '' if group == 'root' else '_components/' + group + '/'
            put(prefix + '_tables/documents.jsonl',
                lines(dict(name=t, id=10001 + i) for i, t in enumerate(tables)))
            for name in tables:
                put(prefix + name + '/documents.jsonl', lines(records.get((group, name), [])))
                put(prefix + name + '/generated_schema.jsonl', '"uniform"\n')
            files = []
            if group in ('root', 'agent') or full:
                ids = list(root_blobs) if group == 'root' else ['file']
                if group != 'rateLimiter':
                    ids.append('late' if final else 'early')
                for obj in ids:
                    content = (group + obj).encode() + b'\x00\xff'
                    if group == 'root' and obj in root_blobs:
                        content = root_blobs[obj]
                    image = content == gif
                    files.append(dict(_id=obj, _creationTime=101.125, size=len(content),
                                      internalId='dummy-' + obj, contentType='image/gif' if image else None,
                                      sha256=base64.b64encode(hashlib.sha256(content).digest()).decode()))
                    put(prefix + '_storage/' + obj + '.bin', content)
            put(prefix + '_storage/documents.jsonl', lines(files))
    return result.getvalue()
