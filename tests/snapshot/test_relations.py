import copy
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout

from relations import validate_relations


def add(rows, table, identifier, group="root", **fields):
    row = dict(_id=identifier, **fields)
    rows[group, table, identifier] = row
    return row


def image(rows, purpose, **links):
    add(rows, "_storage", "blob", contentType=None, size=8)
    return add(rows, "commentImages", "image", owner="alice", purpose=purpose,
               contentType="image/png", storageId="blob", size=8, **links)


def assistant():
    rows = {}
    add(rows, "assistantRuns", "run", conversationId="chat", owner="alice",
        status="completed", promptMessageId="question", promptOrder=0, streamId="expired")
    add(rows, "assistantConversations", "chat", threadId="a", owner="alice")
    add(rows, "threads", "a", "agent", userId="alice")
    add(rows, "messages", "question", "agent", threadId="a", order=0, message={"role": "user"})
    return rows


class RelationsTest(unittest.TestCase):
    def rejected(self, rows):
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output), self.assertRaises(ValueError) as caught:
            validate_relations(rows)
        self.assertRegex(str(caught.exception), r"^[A-Z_]+$")
        self.assertEqual(output.getvalue(), "")

    def test_historical_parent_and_likes_survive_deletion(self):
        rows = {}
        page = "/docs/legacy/"
        add(rows, "comments", "child", parentId="parent", pathname=page, likeCount=1)
        add(rows, "comments", "parent", pathname=page, owner="github:user:123",
            body="", authorName="", imageIds=[], deletedAt=0, likeCount=0)
        add(rows, "commentLikes", "old", owner="alice", commentId="parent")
        add(rows, "commentLikes", "new", owner="alice", commentId="child")
        add(rows, "articleLikes", "article", pathname=page, owner="alice")
        stats = add(rows, "commentStats", "counters", pathname=page, likeCount=1, commentCount=1)
        original = copy.deepcopy(rows)
        self.assertEqual(validate_relations(rows), 3)
        self.assertEqual(rows, original)
        stats["commentCount"] = 2
        self.rejected(rows)
        del rows["root", "commentStats", "counters"]
        self.assertEqual(validate_relations(rows), 3)
        rows["root", "comments", "child"]["likeCount"] = 0
        self.rejected(rows)

    def test_no_live_page_or_notification_required(self):
        rows = {}
        add(rows, "articleLikes", "old", owner="alice", pathname="/former-page/")
        add(rows, "notifications", "n", commentId="gone", kind="comment_reply")
        add(rows, "notifications", "n2", threadId="gone", messageId="gone")
        add(rows, "emailSendLog", "log", notificationId="gone")
        add(rows, "streamDeltas", "delta", "agent", streamId="gone")
        add(rows, "threads", "pending_cleanup", "agent")
        add(rows, "rateLimits", "r", "rateLimiter")
        self.assertEqual(validate_relations(rows), 0)

    def test_parent_must_exist_and_stay_within_one_article(self):
        for target in ("missing:private", "other", "self", [], None):
            rows = {}
            add(rows, "comments", "self", pathname="/one/", parentId=target)
            add(rows, "comments", "other", pathname="/two/")
            self.rejected(rows)
        rows = {}
        for i in range(1600):
            add(rows, "comments", str(i), pathname="/one/", parentId=str(i + 1))
        last = add(rows, "comments", "1600", pathname="/one/")
        self.assertEqual(validate_relations(rows), 1600)
        last["parentId"] = "700"
        self.rejected(rows)

    def test_like_target_and_uniqueness(self):
        for table, fields in (("articleLikes", {"pathname": "/one/"}),
                              ("commentLikes", {"commentId": "c"})):
            rows = {}
            add(rows, "comments", "c", pathname="/one/")
            for key in ("x", "y"):
                add(rows, table, key, owner="alice", **fields)
            self.rejected(rows)
        rows = {}
        add(rows, "commentLikes", "x", commentId="missing", owner="alice")
        self.rejected(rows)
        rows = {}
        add(rows, "commentStats", "s", pathname="/one/", likeCount=2, commentCount=0)
        self.rejected(rows)

    def test_invalid_legacy_fields_do_not_turn_live_comments_into_tombstones(self):
        rows = {}
        comment = add(rows, "comments", "self", pathname="/legacy/", deletedAt=None)
        self.rejected(rows)
        del comment["deletedAt"]
        comment["likeCount"] = False
        self.rejected(rows)
        del comment["likeCount"]
        self.assertEqual(validate_relations(rows), 0)

    def test_comment_image_owner_storage_and_both_directions(self):
        rows = {}
        upload = image(rows, "comment")
        self.assertEqual(validate_relations(rows), 1)
        comment = add(rows, "comments", "c", pathname="/one/", owner="alice", imageIds=["image"])
        self.rejected(rows)
        upload["commentId"] = "c"
        self.assertEqual(validate_relations(rows), 3)
        for values in ([], ["image", "image"], ["other"], "image", [{}]):
            comment["imageIds"] = values
            self.rejected(rows)
        comment["imageIds"] = ["image"]
        for field, bad in (("owner", "other"), ("commentId", "bad"), ("threadId", "t"),
                           ("purpose", "consultation"), ("size", 9), ("storageId", "bad")):
            broken = copy.deepcopy(rows)
            broken["root", "commentImages", "image"][field] = bad
            self.rejected(broken)
        comment["deletedAt"] = 5
        self.rejected(rows)
        del comment["deletedAt"]
        rows["root", "_storage", "blob"]["contentType"] = "image/gif"
        self.rejected(rows)
        rows["agent", "_storage", "blob"] = rows.pop(("root", "_storage", "blob"))
        self.rejected(rows)

    def test_consultation_attachment_belongs_to_message_sender_and_thread(self):
        rows = {}
        upload = image(rows, "consultation")
        self.assertEqual(validate_relations(rows), 1)
        add(rows, "consultationThreads", "thread", owner="alice")
        post = add(rows, "consultationMessages", "post", threadId="thread",
                   sender="member", senderIdentity="alice", imageIds=["image"])
        add(rows, "consultationMessages", "reply", threadId="thread",
            sender="author", senderIdentity="author")
        upload["threadId"] = "thread"
        self.rejected(rows)
        upload["messageId"] = "post"
        self.assertEqual(validate_relations(rows), 6)
        add(rows, "consultationThreads", "another", owner="alice")
        for field, bad in (("threadId", "another"), ("messageId", "reply"),
                           ("owner", "author"), ("commentId", "unexpected")):
            broken = copy.deepcopy(rows)
            broken["root", "commentImages", "image"][field] = bad
            self.rejected(broken)
        post["senderIdentity"] = upload["owner"] = "wrong-member"
        self.rejected(rows)
        post["sender"] = "author"
        self.assertEqual(validate_relations(rows), 6)
        del rows["root", "consultationThreads", "thread"]
        self.rejected(rows)

    def test_conversation_is_bound_to_its_agent_thread_and_saved_prompt(self):
        rows = assistant()
        self.assertEqual(validate_relations(rows), 4)
        add(rows, "threads", "another", "agent", userId="alice")
        for key, patch in [
            (("agent", "threads", "a"), {"userId": "mallory"}),
            (("agent", "messages", "question"), {"threadId": "another"}),
            (("agent", "messages", "question"), {"userId": "mallory"}),
            (("agent", "messages", "question"), {"order": False}),
            (("agent", "messages", "question"), {"message": {"role": "assistant"}}),
            (("root", "assistantRuns", "run"), {"owner": "mallory"}),
            (("root", "assistantRuns", "run"), {"conversationId": "gone"}),
            (("root", "assistantRuns", "run"), {"promptMessageId": "gone"}),
            (("root", "assistantRuns", "run"), {"promptOrder": 1}),
            (("root", "assistantRuns", "run"), {"promptOrder": False}),
        ]:
            broken = copy.deepcopy(rows)
            broken[key].update(patch)
            self.rejected(broken)
        rows["root", "messages", "question"] = rows.pop(("agent", "messages", "question"))
        self.rejected(rows)

    def test_active_run_must_be_active_and_point_back(self):
        rows = assistant()
        chat = rows["root", "assistantConversations", "chat"]
        chat["activeRunId"] = "run"
        self.rejected(rows)
        rows["root", "assistantRuns", "run"]["status"] = "running"
        self.assertEqual(validate_relations(rows), 5)
        del chat["activeRunId"]
        self.rejected(rows)
        add(rows, "threads", "b", "agent", userId="alice")
        add(rows, "assistantConversations", "another", threadId="b", owner="alice", activeRunId="run")
        chat["activeRunId"] = "run"
        self.rejected(rows)

    def test_agent_files_use_the_calling_apps_storage(self):
        rows = assistant()
        rows["agent", "messages", "question"]["fileIds"] = ["asset"]
        add(rows, "streamingMessages", "s", "agent", threadId="a", fileRefs=[{"fileId": "asset"}])
        self.rejected(rows)
        add(rows, "files", "asset", "agent", storageId="blob")
        self.rejected(rows)
        add(rows, "_storage", "blob")
        self.assertEqual(validate_relations(rows), 7)
