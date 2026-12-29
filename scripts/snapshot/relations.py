"""Read-only checks on decoded snapshot rows. Errors must never carry row data.

Only count checked ID edges, including both directions of image bindings.
A pathname is an existing storage key, not a reference to a live article table.
Notification targets and mail logs can outlive their targets. Agent stream IDs,
deltas and deprecated parent IDs can survive asynchronous cleanup. Preserve these
soft links without treating them as evidence that live content still exists.
"""

from collections import Counter


def _check(ok, code):
    if not ok:
        raise ValueError(code)


def _key(value):
    _check(isinstance(value, str) and value != "", "INVALID_RELATION_KEY")
    return value


def _array(row, field):
    values = row.get(field, [])
    _check(isinstance(values, list), "INVALID_RELATION_ARRAY")
    return values


def _images(row):
    ids = [_key(value) for value in _array(row, "imageIds")]
    _check(len(ids) <= 4 and len(set(ids)) == len(ids), "INVALID_IMAGE_LIST")
    return ids


def _check_chains(parents):
    # A deep imported discussion must not exhaust the Python recursion limit.
    done = set()
    for start in parents:
        path = set()
        current = start
        while current in parents and current not in done:
            _check(current not in path, "COMMENT_PARENT_CYCLE")
            path.add(current)
            current = parents[current]
        done.update(path)


def _count(recorded, actual):
    _check(type(recorded) in (int, float) and recorded == actual, "LIKE_OR_COMMENT_COUNT_MISMATCH")


def validate_relations(rows: dict) -> int:
    """Validate one environment keyed by (group, table, source ID), without mutation."""
    checked = 0
    seen = set()

    def link(table, target, group="root"):
        nonlocal checked
        result = rows.get((group, table, _key(target)))
        _check(isinstance(result, dict), "MISSING_RELATION_TARGET")
        checked += 1
        return result

    def unique(kind, *parts):
        key = (kind, *parts)
        _check(key not in seen, "DUPLICATE_RELATION")
        seen.add(key)

    parents = {}
    visible, article_likes, comment_likes = Counter(), Counter(), Counter()
    active = ("queued", "running")

    # Validate the index before following any edge, irrespective of ZIP ordering.
    _check(isinstance(rows, dict), "INVALID_RELATION_INDEX")
    for key, row in rows.items():
        _check(isinstance(key, tuple) and len(key) == 3 and isinstance(row, dict),
               "INVALID_RELATION_INDEX")
        source_id = key[2]
        _check(row.get("_id", source_id) == _key(source_id), "INVALID_RELATION_INDEX")

    for (group, table, source_id), row in rows.items():
        if group == "agent":
            if table == "messages":
                link("threads", row.get("threadId"), "agent")
                for file_id in _array(row, "fileIds"):
                    link("files", file_id, "agent")
            elif table == "files":
                # The app's Agent client stores the blob on the calling context.
                link("_storage", row.get("storageId"))
            elif table == "streamingMessages":
                for item in _array(row, "fileRefs"):
                    _check(isinstance(item, dict), "INVALID_AGENT_FILE_REFERENCE")
                    link("files", item.get("fileId"), "agent")
            continue
        if group != "root":
            continue

        if table == "comments":
            pathname = _key(row.get("pathname"))
            if "parentId" in row:
                parent = link("comments", row["parentId"])
                _check(parent.get("pathname") == pathname, "COMMENT_PARENT_PATH_MISMATCH")
                parents[source_id] = row["parentId"]
            if "externalId" in row:
                unique("externalId", _key(row["externalId"]))
            if "deletedAt" in row:
                _check(type(row["deletedAt"]) in (int, float), "INVALID_COMMENT_TOMBSTONE")
            else:
                visible[pathname] += 1

        elif table == "articleLikes":
            pathname = _key(row.get("pathname"))
            unique(table, pathname, _key(row.get("owner")))
            article_likes[pathname] += 1

        elif table == "commentLikes":
            # Removing a comment resets its visible count but retains old like rows.
            link("comments", row.get("commentId"))
            unique(table, row["commentId"], _key(row.get("owner")))
            comment_likes[row["commentId"]] += 1

        elif table == "consultationMessages":
            thread = link("consultationThreads", row.get("threadId"))
            sender = _key(row.get("senderIdentity"))
            _check(row.get("sender") in ("member", "author"), "INVALID_CONSULTATION_SENDER")
            if row["sender"] == "member":
                _check(thread.get("owner") == sender, "CONSULTATION_OWNER_MISMATCH")

        elif table == "commentImages":
            blob = link("_storage", row.get("storageId"))
            unique("imageStorage", row["storageId"])
            _check(type(row.get("size")) in (int, float) and blob.get("size") == row["size"]
                   and blob.get("contentType") in (None, _key(row.get("contentType"))),
                   "IMAGE_METADATA_MISMATCH")
            owner = _key(row.get("owner"))
            purpose = row.get("purpose")
            if purpose == "comment":
                _check("threadId" not in row and "messageId" not in row, "IMAGE_PURPOSE_MISMATCH")
                if "commentId" not in row:
                    continue  # Unbound uploads have their own expiry clock.
                target = link("comments", row["commentId"])
                _check(target.get("owner") == owner and "deletedAt" not in target,
                       "IMAGE_OWNER_MISMATCH")
            else:
                _check(purpose == "consultation" and "commentId" not in row
                       and ("messageId" in row) == ("threadId" in row), "IMAGE_PURPOSE_MISMATCH")
                if "messageId" not in row:
                    continue
                target = link("consultationMessages", row["messageId"])
                link("consultationThreads", row["threadId"])
                _check(target.get("senderIdentity") == owner and target.get("threadId") == row["threadId"],
                       "IMAGE_OWNER_MISMATCH")
            _check(source_id in _images(target), "IMAGE_BINDING_MISMATCH")

        elif table == "assistantConversations":
            thread = link("threads", row.get("threadId"), "agent")
            unique("conversationThread", row["threadId"])
            _check(thread.get("userId") == _key(row.get("owner")), "AGENT_THREAD_OWNER_MISMATCH")
            if "activeRunId" in row:
                run = link("assistantRuns", row["activeRunId"])
                _check(run.get("conversationId") == source_id and run.get("status") in active,
                       "ACTIVE_RUN_MISMATCH")

        elif table == "assistantRuns":
            conversation = link("assistantConversations", row.get("conversationId"))
            owner = _key(row.get("owner"))
            _check(conversation.get("owner") == owner, "RUN_OWNER_MISMATCH")
            if row.get("status") in active:
                _check(conversation.get("activeRunId") == source_id, "ACTIVE_RUN_MISMATCH")
            prompt = link("messages", row.get("promptMessageId"), "agent")
            message = prompt.get("message")
            order = row.get("promptOrder")
            _check(type(order) in (int, float) and 0 <= order <= 2**53 - 1 and order == int(order),
                   "INVALID_PROMPT_ORDER")
            _check(isinstance(message, dict) and message.get("role") == "user"
                   and prompt.get("threadId") == conversation.get("threadId")
                   and prompt.get("userId", owner) == owner
                   and type(prompt.get("order")) in (int, float) and prompt["order"] == order,
                   "RUN_PROMPT_MISMATCH")
            unique("promptOrder", row["conversationId"], order)

        if table in ("comments", "consultationMessages"):
            field = "commentId" if table == "comments" else "messageId"
            for image_id in _images(row):
                image = link("commentImages", image_id)
                _check(image.get(field) == source_id, "IMAGE_BINDING_MISMATCH")

    _check_chains(parents)
    # Older articles can have no stats row. Never manufacture a counter or
    # require a present-day page for an original (possibly renamed) pathname.
    for (group, table, source_id), row in rows.items():
        if group != "root":
            continue
        if table == "commentStats":
            pathname = _key(row.get("pathname"))
            unique(table, pathname)
            _count(row.get("commentCount"), visible[pathname])
            _count(row.get("likeCount"), article_likes[pathname])
        if table == "comments" and "deletedAt" not in row and "likeCount" in row:
            _count(row["likeCount"], comment_likes[source_id])
    return checked
